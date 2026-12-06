import type { DatabaseSync } from 'node:sqlite';
import type { CityKey } from '../../config/settings';
import { CAMBODIA_LOCATIONS, extractCoordinatesFromMapsUrl, extractPropertyPinCoordinatesFromMapsUrl, getCanonicalLocationKey, getFilterSangkat, isCoordinateInSanityBounds } from '../../config/locations';
import { isKnownKhmer24AdministrativePin } from '../../modules/parser/source-geography';
import { extractPropertyMapUrlFromText, isGoogleMapsDestinationUrl, isGoogleMapsUrl } from '../../modules/parser/source-map-location';
import type { Property, PropertyFilterOptions } from './properties.repo';

type CanonicalRow = Record<string, unknown>;
type ReadStats = { queryCount: number; candidateCount: number; countMs: number; listMs: number; sqlMs: number; mappingMs: number; totalMs: number };

function jsonObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return {};
  try { const parsed: unknown = JSON.parse(value); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}; }
  catch { return {}; }
}
function jsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try { const parsed: unknown = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; }
  catch { return []; }
}
function stringList(value: unknown): string[] { return jsonArray(value).filter((entry): entry is string => typeof entry === 'string'); }
function nonEmpty(value: unknown): string | null { return typeof value === 'string' && value.trim() ? value.trim() : null; }

function hostedMediaUrl(hash: string, variant: 'full' | 'thumb', sourceUrl: unknown): string {
  const original = nonEmpty(sourceUrl);
  let fallback = '';
  if (original) {
    try {
      const protocol = new URL(original).protocol;
      if (protocol === 'http:' || protocol === 'https:') fallback = '#source=' + encodeURIComponent(original);
    } catch { /* Invalid historical source URL: browser will show a placeholder. */ }
  }
  return `/api/v1/media/${hash}/${variant}${fallback}`;
}

const OUT_OF_AREA_TERMS = [
  'phnom penh','phnompenh','ភ្នំពេញ','kandal','kandal province','kandal district','kandal, cambodia','ខេត្តកណ្ដាល','kampot','kep',
  'sihanoukville','preah sihanouk','battambang','poipet','kampong cham','kampong thom','kampong speu',
  'kampong chhnang','koh kong','kratie','mondulkiri','ratanakiri','pursat','takeo','svay rieng','bavet',
  'stung treng','pailin','banteay meanchey','prey veng','tbong khmum','តាកែវ','បាត់ដំបង','ព្រះសីហនុ',
];
const EXPLICIT_TEXT_CITY_TERMS = ['phnom penh','phnompenh','ភ្នំពេញ','kandal','kandal province','kandal district','kandal, cambodia','ខេត្តកណ្ដាល','sihanoukville','preah sihanouk','takeo','តាកែវ','បាត់ដំបង','ព្រះសីហនុ'];
const SIEM_REAP_LOCAL_TERMS = ['wat bo','sala kamreuk','sala kamraeuk','svay dangkum','sla kram','chreav','chong kaosou','wat damnak','wat polanka','bakong','pradak','kandaek','phare circus','pub street','old market'];
const LIKE_ESCAPE = (value: string) => `%${value.toLowerCase().replace(/[!%_]/g,'!$&')}%`;
const PROJECTED_LOCATION_SQL = `COALESCE(NULLIF(TRIM(l.explicit_location),''),NULLIF(TRIM(l.sangkat),''),
  NULLIF(TRIM(p.explicit_location),''),NULLIF(TRIM(p.sangkat),''),NULLIF(TRIM(p.canonical_address),''),
  NULLIF(TRIM(l.city),''),NULLIF(TRIM(p.city),''),'siem_reap')`;
const FILTER_SANGKAT_SQL = `homeasy_filter_sangkat_candidates(l.explicit_location,l.sangkat,
  p.explicit_location,p.sangkat,p.canonical_address,?)`;

function firstVerifiedSangkat(values: unknown[], city: CityKey) {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const sangkat = getFilterSangkat(value, city);
    if (sangkat) return sangkat;
  }
  return undefined;
}

/** Read-only canonical projection. Filtering, ordering, counting and pagination are executed in SQLite. */
export class CanonicalListingRepository {
  lastDiagnostics: ReadStats = { queryCount: 2, candidateCount: 0, countMs: 0, listMs: 0, sqlMs: 0, mappingMs: 0, totalMs: 0 };
  constructor(private readonly db: DatabaseSync) {
    // Read-only derived lookup, shared by metadata and filtered list/map queries.
    // No stored location or SQLite schema is modified.
    db.function('homeasy_filter_sangkat_candidates', { deterministic: true }, (
      explicitLocation: unknown, sangkat: unknown, propertyLocation: unknown,
      propertySangkat: unknown, propertyAddress: unknown, city: unknown,
    ) => {
      if (city !== 'siem_reap' && city !== 'phnom_penh') return null;
      const entry = firstVerifiedSangkat([
        explicitLocation, sangkat, propertyLocation, propertySangkat, propertyAddress,
      ], city);
      return entry ? getCanonicalLocationKey(entry.canonicalName, city) : null;
    });
  }

  searchProperties(options: PropertyFilterOptions = {}): { items: Property[]; total: number } {
    const started = performance.now();
    const { whereSql, params } = this.buildWhere(options);
    const from = this.fromSql();
    const limit = Math.max(1, Math.min(options.limit ?? 20, 500));
    const offset = Math.max(0, options.offset ?? 0);
    const sqlStarted = performance.now();
    const rows = this.db.prepare(this.listSql(options, from, whereSql))
      .all(...params, limit, offset) as CanonicalRow[];
    const listMs = performance.now() - sqlStarted;
    // The window total reuses the expensive geographic and offer eligibility scan.
    // A page beyond the end has no row carrying that total, so count only then.
    const countStarted = performance.now();
    const total = rows.length ? Number(rows[0].__total) : Number((this.db.prepare(`SELECT COUNT(*) AS total ${from} ${whereSql}`).get(...params) as { total: number }).total);
    const countMs = performance.now() - countStarted;
    const sqlMs = performance.now() - sqlStarted;
    const mappingStarted = performance.now();
    const items = rows.map((row) => this.toProperty(row, false));
    const mappingMs = performance.now() - mappingStarted;
    this.lastDiagnostics = { queryCount: rows.length ? 1 : 2, candidateCount: rows.length, countMs: +countMs.toFixed(2), listMs: +listMs.toFixed(2), sqlMs: +sqlMs.toFixed(2), mappingMs: +mappingMs.toFixed(2), totalMs: +(performance.now()-started).toFixed(2) };
    return { items, total };
  }

  /** Stream every eligible map candidate in list order. Viewport filtering and
   * the exact-marker cap happen after GPS validation; area counts need all rows. */
  forEachMapProperty(options: PropertyFilterOptions, visit: (property: Property) => void): number {
    const { whereSql, params } = this.buildWhere(options);
    let count = 0;
    const rows = this.db.prepare(this.listSql(options, this.fromSql(), whereSql, false)).iterate(...params);
    for (const row of rows) {
      visit(this.toProperty(row as CanonicalRow, false));
      count += 1;
    }
    return count;
  }

  /** Aggregate metadata for the entire public cohort without the 500-card limit
   * or the expensive photo/contact/detail projections. Keep location fallbacks
   * identical to toProperty() and eligibility identical to searchProperties(). */
  getMetadata(city: CityKey): {
    locations: Array<{ location: string; count: number }>;
    categories: Array<{ category: string; count: number }>;
    priceRange: { minPrice: number; maxPrice: number };
  } {
    const { whereSql, params } = this.buildWhere({ city, type: 'rent' });
    const rows = this.db.prepare(`SELECT l.category,l.price,l.explicit_location,l.sangkat,
        p.explicit_location AS property_explicit_location,p.sangkat AS property_sangkat,p.canonical_address,
        COALESCE(NULLIF(l.city,''),NULLIF(p.city,'')) AS projection_city
        ${this.fromSql()} ${whereSql}`).iterate(...params);
    const locations = new Map<string, number>();
    const categories = new Map<string, number>();
    let minPrice = 0;
    let maxPrice = 0;
    for (const row of rows) {
      const item = row as CanonicalRow;
      const sangkat = firstVerifiedSangkat([
        item.explicit_location, item.sangkat, item.property_explicit_location,
        item.property_sangkat, item.canonical_address,
      ], city);
      if (sangkat) locations.set(sangkat.canonicalName, (locations.get(sangkat.canonicalName) ?? 0) + 1);
      const category = nonEmpty(item.category);
      if (category) categories.set(category, (categories.get(category) ?? 0) + 1);
      const price = Number(item.price);
      if (price > 0 && (!minPrice || price < minPrice)) minPrice = price;
      if (price > maxPrice) maxPrice = price;
    }
    return {
      locations: [...locations].map(([location, count]) => ({ location, count }))
        .sort((a,b) => b.count - a.count || a.location.localeCompare(b.location)),
      categories: [...categories].map(([category, count]) => ({ category, count })),
      priceRange: { minPrice, maxPrice },
    };
  }

  private listSql(options: PropertyFilterOptions, from: string, whereSql: string, paginated = true): string {
    // Match toProperty().posted_at (the card's age badge) before falling back to scraper sightings.
    const dateOrder = 'COALESCE(o.posted_at,s.published_at,o.last_seen_at,l.last_seen_at) DESC';
    const rentTier=this.rentTierSql(options);
    const cityTier=this.cityTierSql(options.city);
    const confidenceTieBreak = `${cityTier}='EXACT_CITY' DESC,${cityTier}='PROBABLE_CITY' DESC,CASE WHEN ${rentTier}='EXACT' THEN 0 WHEN ${rentTier}='PROBABLE' THEN 1 ELSE 2 END,`;
    const orderBy = options.sort === 'price_asc'
      ? `CASE WHEN l.price IS NULL OR l.price<=0 THEN 1 ELSE 0 END ASC,l.price ASC,${dateOrder},l.id DESC`
      : options.sort === 'price_desc'
        ? `CASE WHEN l.price IS NULL OR l.price<=0 THEN 1 ELSE 0 END ASC,l.price DESC,${dateOrder},l.id DESC`
        : `${dateOrder},${confidenceTieBreak}l.id DESC`;
    return `SELECT ${paginated ? 'COUNT(*) OVER() AS __total, ' : ''}${this.projectionSql(false,options)} ${from} ${whereSql} ORDER BY ${orderBy}${paginated ? ' LIMIT ? OFFSET ?' : ''}`;
  }

  explainSearch(options: PropertyFilterOptions = {}): { count: Array<Record<string, unknown>>; list: Array<Record<string, unknown>> } {
    const { whereSql, params } = this.buildWhere(options);
    const from = this.fromSql();
    const limit = Math.max(1, Math.min(options.limit ?? 20, 500));
    const offset = Math.max(0, options.offset ?? 0);
    return {
      count: this.db.prepare(`EXPLAIN QUERY PLAN SELECT COUNT(*) ${from} ${whereSql}`).all(...params) as Array<Record<string, unknown>>,
      list: this.db.prepare(`EXPLAIN QUERY PLAN ${this.listSql(options, from, whereSql)}`).all(...params,limit,offset) as Array<Record<string, unknown>>,
    };
  }

  /**
   * Returns the exact set of canonical listings that the public catalog can
   * expose for the supplied filters. Operational jobs use this rather than
   * duplicating the publication SQL in a second subsystem.
   */
  listPublicListingIds(options: PropertyFilterOptions = {}): number[] {
    const { whereSql, params } = this.buildWhere(options);
    const rows = this.db.prepare(`SELECT l.id ${this.fromSql()} ${whereSql} ORDER BY l.id ASC`)
      .all(...params) as Array<{ id: number }>;
    return rows.map((row) => row.id);
  }

  getPropertyById(id: number, includeModerated = false): Property | undefined {
    const row = this.db.prepare(`SELECT ${this.projectionSql(true)} ${this.fromSql()}
      WHERE l.id=? ${includeModerated ? '' : "AND l.status='active' AND COALESCE(l.availability_status,'unknown') NOT IN ('rented','removed')"}
        ${includeModerated ? '' : "AND EXISTS(SELECT 1 FROM canonical_listing_moderation m WHERE m.listing_id=l.id AND m.review_status='approved')"}
        ${includeModerated ? '' : `AND ${this.publicFreshnessSql()}`}
        AND s.classification='HOUSING_SUPPLY'
        AND lower(COALESCE(json_extract(l.listing_facts_json,'$.offer_type'),''))<>'sale'
        AND NOT (lower(COALESCE(json_extract(l.listing_facts_json,'$.offer_type'),'')) NOT IN ('rent','rent_or_sale','mixed','rent_and_sale','sale') AND ${this.saleLanguageSql()} AND NOT ${this.rentalLanguageSql()})
    `).get(id) as CanonicalRow | undefined;
    return row ? this.toProperty(row, true) : undefined;
  }

  private fromSql(): string {
    return `FROM canonical_listings l
      LEFT JOIN canonical_properties p ON p.id=l.property_id
      JOIN canonical_listing_source_occurrences o ON o.id=l.primary_source_occurrence_id AND o.is_current=1
      JOIN source_items s ON s.id=o.source_item_id
      LEFT JOIN source_registry sr ON sr.id=o.source_registry_id`;
  }

  /** An old original offer cannot be refreshed by a later repost or a scraper revisit.
   * Use the earliest parseable source publication, including historical occurrences.
   * Unknown publication dates are left eligible until the source provides evidence.
   * content_changed_at is reserved for independently confirmed substantive edits;
   * neither last_seen_at nor an automatically refreshed content hash qualifies. */
  private publicFreshnessSql(): string {
    const published = 'COALESCE(julianday(original.posted_at),julianday(original_source.published_at))';
    // ORDER BY must run before choosing the original. An aggregate MAX() here
    // would evaluate all reposts together and let a fresh copy renew the offer.
    const originalEligible = `(SELECT CASE
      WHEN original.is_current=0 AND original.source_alive=0 AND original.last_check_result='REMOVED'
        AND NOT EXISTS (
          SELECT 1 FROM canonical_listing_source_occurrences reopened
          WHERE reopened.listing_id=l.id AND reopened.source_item_id=original.source_item_id
            AND reopened.is_current=1 AND julianday(reopened.last_seen_at)>julianday(original.ended_at)
        ) THEN 0
      WHEN ${published} IS NULL THEN 1
      WHEN MAX(${published},COALESCE(julianday(original.content_changed_at),${published}))>=julianday('now','-30 days') THEN 1
      ELSE 0 END
      FROM canonical_listing_source_occurrences original
      JOIN source_items original_source ON original_source.id=original.source_item_id
      WHERE original.listing_id=l.id
      ORDER BY ${published} IS NULL,${published} ASC,
        julianday(original.first_seen_at) ASC,original.id ASC LIMIT 1)`;
    return `COALESCE(${originalEligible},1)=1`;
  }

  private projectionSql(detail: boolean, options: PropertyFilterOptions = {}): string {
    const photoProjection = `(SELECT group_concat(photo_url,char(10)) FROM (
        SELECT photo_url FROM (
          SELECT ma.source_url AS photo_url, 0 AS source_order,
            COALESCE((SELECT CAST(raw_photo.key AS INTEGER)
              FROM json_each(COALESCE(json_extract(s.raw_payload_json,'$.photos'),
                json_extract(s.raw_payload_json,'$.listing.photos'),
                json_extract(s.raw_payload_json,'$.image_urls'),
                json_extract(s.raw_payload_json,'$.images'),'[]')) raw_photo
              WHERE ma.source_url=CASE WHEN raw_photo.type='text' THEN raw_photo.value
                ELSE COALESCE(json_extract(raw_photo.value,'$.url'),json_extract(raw_photo.value,'$.uri'),
                  json_extract(raw_photo.value,'$.src')) END
              ORDER BY CAST(raw_photo.key AS INTEGER) LIMIT 1),1000000000+ma.id) AS item_order
          FROM media_asset_source_occurrences maso
          JOIN media_assets ma ON ma.id=maso.media_asset_id
          WHERE maso.listing_id=l.id AND maso.source_occurrence_id=o.id
          UNION ALL
          SELECT CASE WHEN raw_photo.type='text' THEN raw_photo.value
            ELSE COALESCE(json_extract(raw_photo.value,'$.url'),json_extract(raw_photo.value,'$.uri'),json_extract(raw_photo.value,'$.src')) END AS photo_url,
            1 AS source_order, CAST(raw_photo.key AS INTEGER) AS item_order
          FROM json_each(COALESCE(json_extract(s.raw_payload_json,'$.photos'),json_extract(s.raw_payload_json,'$.listing.photos'),
            json_extract(s.raw_payload_json,'$.image_urls'),json_extract(s.raw_payload_json,'$.images'),'[]')) raw_photo
          WHERE NOT EXISTS (
            SELECT 1 FROM media_asset_source_occurrences linked
            JOIN media_assets canonical_media ON canonical_media.id=linked.media_asset_id
            WHERE linked.listing_id=l.id AND linked.source_occurrence_id=o.id
              AND canonical_media.source_url IS NOT NULL AND canonical_media.source_url<>''
          )
        ) WHERE photo_url IS NOT NULL AND photo_url<>''
        GROUP BY photo_url ORDER BY MIN(source_order),MIN(item_order)
      ))`;
    return `l.*, p.latitude,p.longitude,p.property_type AS physical_property_type,p.canonical_address,
      p.explicit_location AS property_explicit_location,p.sangkat AS property_sangkat,
      COALESCE(NULLIF(l.city,''),NULLIF(p.city,'')) AS projection_city,
      o.id AS occurrence_id,o.source_item_id,o.source_registry_id,o.external_id,o.group_id,o.group_name,
      o.source_url AS occurrence_source_url,o.posted_at,o.last_seen_at AS occurrence_last_seen_at,o.last_checked_at,
      (SELECT review_status FROM canonical_listing_moderation m WHERE m.listing_id=l.id) AS review_status,
      s.source_type,s.classification,s.raw_text,s.canonical_url,s.source_url AS item_source_url,s.published_at,
      json_extract(l.listing_facts_json,'$.offer_type') AS offer_type,
      (${this.rentTierSql(options)}) AS match_tier,
      (${this.cityTierSql(options.city)}) AS city_tier,
      (${this.cityEvidenceSql(options.city)}) AS city_evidence,
      json_extract(s.raw_payload_json,'$.listing.latitude') AS source_latitude,
      json_extract(s.raw_payload_json,'$.listing.longitude') AS source_longitude,
      json_extract(s.raw_payload_json,'$.listing.maps_url') AS source_maps_url,
      json_extract(s.raw_payload_json,'$.listing.source_map_url') AS source_map_original_url,
      json_extract(s.raw_payload_json,'$.listing.source_title') AS source_title,
      json_extract(l.listing_facts_json,'$.electricity_rate') AS electricity_rate,
      json_extract(l.listing_facts_json,'$.water_rate') AS water_rate,
      json_extract(l.listing_facts_json,'$.landmarks') AS facts_landmarks,
      json_extract(l.listing_facts_json,'$.marketing_landmarks') AS facts_marketing_landmarks,
      COALESCE((SELECT group_concat(normalized_value,' / ') FROM source_item_identifiers si
        WHERE si.source_item_id=s.id AND si.type IN ('PHONE','WHATSAPP')),json_extract(s.raw_payload_json,'$.direct_contact.phone'),
        json_extract(s.raw_payload_json,'$.listing.phone')) AS contact_phone,
      (SELECT group_concat(normalized_value,' / ') FROM source_item_identifiers si
        WHERE si.source_item_id=s.id AND si.type='TELEGRAM') AS contact_telegram,
      ${photoProjection} AS occurrence_media,
      (SELECT json_group_array(json_object(
        'ordinal',ordered.ordinal,'sourceUrl',ordered.source_url,
        'fullHash',ordered.full_hash,'thumbHash',ordered.thumb_hash,
        'photoCount',ordered.photo_count))
        FROM (SELECT photo.ordinal,photo.source_url,photo.full_hash,photo.thumb_hash,
          (SELECT COUNT(*) FROM hosted_media_gallery_photos all_photos WHERE all_photos.gallery_id=gallery.id) AS photo_count
          FROM hosted_media_galleries gallery
          JOIN hosted_media_gallery_photos photo ON photo.gallery_id=gallery.id
          JOIN hosted_media_files full_file ON full_file.hash=photo.full_hash
          JOIN hosted_media_files thumb_file ON thumb_file.hash=photo.thumb_hash
          WHERE gallery.source_item_id=s.id AND gallery.is_active=1 AND gallery.purged_at IS NULL
            AND s.source_type='FACEBOOK_GROUP'
          ORDER BY photo.ordinal
        ) ordered) AS hosted_media
      ${detail ? ',s.raw_payload_json' : ''}`;
  }

  private buildWhere(options: PropertyFilterOptions): { whereSql: string; params: Array<string | number> } {
    const clauses = [
      "s.classification='HOUSING_SUPPLY'",
    ];
    // Admin moderation queues include pending/rejected and inactive entries.
    // Public reads remain strictly active and available.
    if (!options.includeInactive) {
      clauses.push("l.status='active'", "COALESCE(l.availability_status,'unknown') NOT IN ('rented','removed')");
      clauses.push(this.publicFreshnessSql());
    }
    const params: Array<string | number> = [];
    if (options.canonicalListingIds !== undefined) {
      // One JSON parameter avoids SQLite variable limits for large districts.
      clauses.push('l.id IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(options.canonicalListingIds));
    }
    if (!(options.reviewStatus === 'all' && options.includeInactive)) {
      if (options.reviewStatus) { clauses.push('EXISTS(SELECT 1 FROM canonical_listing_moderation m WHERE m.listing_id=l.id AND m.review_status=?)'); params.push(options.reviewStatus); }
      else clauses.push("EXISTS(SELECT 1 FROM canonical_listing_moderation m WHERE m.listing_id=l.id AND m.review_status='approved')");
    }
    if (options.type !== 'sale') {
      const offer="lower(COALESCE(json_extract(l.listing_facts_json,'$.offer_type'),''))";
      clauses.push(`${offer}<>'sale'`);
      clauses.push(`NOT (${offer} NOT IN ('rent','rent_or_sale','mixed','rent_and_sale','sale') AND ${this.saleLanguageSql()} AND NOT ${this.rentalLanguageSql()})`);
    }
    if (options.city) {
      if (options.city === 'siem_reap') {
        const text="lower(COALESCE(l.title,'')||' '||COALESCE(l.description,'')||' '||COALESCE(s.raw_text,'')||' '||COALESCE(l.explicit_location,'')||' '||COALESCE(l.sangkat,'')||' '||COALESCE(p.explicit_location,'')||' '||COALESCE(p.sangkat,'')||' '||COALESCE(p.canonical_address,''))";
        const local=SIEM_REAP_LOCAL_TERMS.map((term)=>`${text} LIKE '%${term}%'`).join(' OR ');
        const explicitText=`(${text} LIKE '%siem reap%' OR ${text} LIKE '%siemreap%' OR ${text} LIKE '%សៀមរាប%')`;
        clauses.push(`(l.city='siem_reap' OR p.city='siem_reap' OR sr.city=? OR (${local}) OR ${explicitText})`); params.push(options.city);
        clauses.push(this.notOutOfAreaSql(params));
      }
      else if (options.city === 'phnom_penh') clauses.push(this.containsCitySql('phnom penh', params));
      else { clauses.push('(l.city=? OR p.city=? OR sr.city=?)'); params.push(options.city,options.city,options.city); }
    }
    // The Mini App currently asks only for rent. Unknown/zero prices cannot be represented by its DTO yet.
    if (options.type) {
      if (options.type !== 'rent') { clauses.push("json_extract(l.listing_facts_json,'$.offer_type')=?"); params.push(options.type); }
    }
    if (options.category) { clauses.push('l.category=?'); params.push(options.category); }
    // A contradictory interval is empty even for listings with unknown prices.
    if (options.minPrice !== undefined && options.maxPrice !== undefined && options.maxPrice > 0 && options.minPrice > options.maxPrice) {
      clauses.push('1=0');
    }
    if (options.minPrice !== undefined && options.minPrice >= 0) { clauses.push('(l.price IS NULL OR l.price<=0 OR l.price>=?)'); params.push(options.minPrice); }
    if (options.maxPrice !== undefined && options.maxPrice > 0) { clauses.push('(l.price IS NULL OR l.price<=0 OR l.price<=?)'); params.push(options.maxPrice); }
    if (options.bedrooms?.length) {
      const exactBedrooms = options.bedrooms.filter((count) => count !== 4);
      const selections: string[] = [];
      if (exactBedrooms.length) {
        selections.push(`l.bedrooms IN (${exactBedrooms.map(() => '?').join(',')})`);
        params.push(...exactBedrooms);
      }
      if (options.bedrooms.includes(4)) {
        selections.push('l.bedrooms >= ?');
        params.push(4);
      }
      clauses.push(`(${selections.join(' OR ')})`);
    }
    if (options.bathrooms?.length) { clauses.push(`l.bathrooms IN (${options.bathrooms.map(()=>'?').join(',')})`); params.push(...options.bathrooms); }
    if (options.hasPool) clauses.push("json_extract(l.listing_facts_json,'$.has_pool')=1");
    if (options.petFriendly) clauses.push('l.pet_friendly=1');
    if (options.primaryLandmark) { clauses.push("EXISTS(SELECT 1 FROM json_each(l.listing_facts_json,'$.landmarks') WHERE lower(value)=lower(?))"); params.push(options.primaryLandmark); }
    if (typeof options.minLeaseMax === 'number' && options.minLeaseMax > 0) {
      // Unknown lease terms remain eligible, matching the legacy search contract.
      clauses.push('(l.min_lease_months IS NULL OR l.min_lease_months<=?)');
      params.push(options.minLeaseMax);
    }
    if (options.locations?.length) {
      // Filter the same projected primary location that supplies dropdown counts.
      // Accept old saved raw labels (Wat Bo etc.) and legacy unknown exact labels.
      const keyed: string[] = [];
      const raw: string[] = [];
      for (const location of options.locations) {
        const city = options.city ?? 'siem_reap';
        const entry = CAMBODIA_LOCATIONS.find((candidate) => candidate.city === city
          && candidate.administrativeType === 'sangkat' && candidate.canonicalName.toLowerCase() === location.trim().toLowerCase())
          ?? getFilterSangkat(location, city);
        if (entry) keyed.push(getCanonicalLocationKey(entry.canonicalName, city)!);
        else raw.push(location.trim().toLowerCase());
      }
      const alternatives: string[] = [];
      if (keyed.length) {
        alternatives.push(`${FILTER_SANGKAT_SQL} IN (${keyed.map(() => '?').join(',')})`);
        params.push(options.city ?? 'siem_reap', ...keyed);
      }
      if (raw.length) {
        alternatives.push(`lower(TRIM(${PROJECTED_LOCATION_SQL})) IN (${raw.map(() => '?').join(',')})`);
        params.push(...raw);
      }
      clauses.push(`(${alternatives.join(' OR ')})`);
    }
    if (options.query?.trim()) {
      const pattern=LIKE_ESCAPE(options.query.trim());
      clauses.push("(lower(l.title) LIKE ? ESCAPE '!' OR lower(l.description) LIKE ? ESCAPE '!' OR lower(COALESCE(l.explicit_location,l.sangkat,p.canonical_address,'')) LIKE ? ESCAPE '!')");
      params.push(pattern,pattern,pattern);
    }
    return { whereSql:`WHERE ${clauses.join(' AND ')}`, params };
  }

  private notOutOfAreaSql(params: Array<string | number>): string {
    const locationText = "lower(COALESCE(l.city,'')||' '||COALESCE(p.city,'')||' '||COALESCE(l.explicit_location,'')||' '||COALESCE(p.explicit_location,'')||' '||COALESCE(l.sangkat,'')||' '||COALESCE(p.sangkat,'')||' '||COALESCE(p.canonical_address,' ' )||' '||COALESCE(json_extract(l.listing_facts_json,'$.explicit_location'),''))";
    const factCity = "lower(replace(COALESCE(json_extract(l.listing_facts_json,'$.city'),''),'_',' '))";
    const title = "lower(COALESCE(l.title,''))";
    const rawText = "lower(COALESCE(s.raw_text,''))";
    const text = `(${title}||' '||${rawText})`;
    const explicitOutside = this.anyCityLike(locationText,params);
    const extractedOutside = this.anyCityLike(factCity,params);
    const textualOutside = EXPLICIT_TEXT_CITY_TERMS.map((city)=>{
      const p=city.replace(/'/g,"''");
      if (city.includes('province')||city.includes('district')||city.includes(',')||/[^\p{ASCII}]/u.test(city)) return `${text} LIKE '%${p}%'`;
      return `(${text} LIKE '%located in ${p}%' OR ${text} LIKE '%location: ${p}%' OR ${text} LIKE '%in ${p}%' OR ${text} LIKE '%${p}, cambodia%')`;
    }).join(' OR ');
    const titleOutside=EXPLICIT_TEXT_CITY_TERMS.map((city)=>{
      const p=city.replace(/'/g,"''");
      if (city.includes('province')||city.includes('district')||city.includes(',')||/[^\p{ASCII}]/u.test(city)) return `${title} LIKE '%${p}%'`;
      return `(${title} LIKE '%located in ${p}%' OR ${title} LIKE '%location: ${p}%' OR ${title} LIKE '%in ${p}%' OR ${title} LIKE '%${p}, cambodia%')`;
    }).join(' OR ');
    return `NOT (${explicitOutside} OR (${extractedOutside} AND lower(COALESCE(json_extract(l.listing_facts_json,'$.explicit_location'),'')) NOT LIKE '%siem reap%')
      OR (${titleOutside}) OR ((${textualOutside}) AND lower(COALESCE(l.explicit_location,p.explicit_location,l.sangkat,p.sangkat,'')) NOT LIKE '%siem reap%'
        AND lower(COALESCE(json_extract(l.listing_facts_json,'$.city'),'')) NOT LIKE '%siem reap%'))`;
  }

  private containsCitySql(city: string, params: Array<string | number>): string {
    const fields=["lower(COALESCE(l.explicit_location,''))","lower(COALESCE(l.sangkat,''))","lower(COALESCE(json_extract(l.listing_facts_json,'$.city'),''))"];
    return `(${fields.map((field)=>{params.push(`%${city}%`);return `${field} LIKE ?`;}).join(' OR ')})`;
  }

  private rentTextSql(): string {
    return "lower(COALESCE(l.title,'')||' '||COALESCE(l.description,'')||' '||COALESCE(s.raw_text,''))";
  }

  private rentalLanguageSql(): string {
    const text=this.rentTextSql();
    // Monthly installments can describe a sale. Require rental intent, not merely a recurring payment.
    return `(${text} LIKE '%for rent%' OR ${text} LIKE '%rental%' OR ${text} LIKE '% rent%' OR ${text} LIKE '%lease%' OR ${text} LIKE '%ជួល%')`;
  }

  private saleLanguageSql(): string {
    const text=this.rentTextSql();
    return `(${text} LIKE '%for sale%' OR ${text} LIKE '%selling%' OR ${text} LIKE '% sale%' OR ${text} LIKE '% sell%' OR ${text} LIKE '%លក់%')`;
  }

  private rentTierSql(options: PropertyFilterOptions = {}): string {
    const offer="lower(COALESCE(json_extract(l.listing_facts_json,'$.offer_type'),''))";
    const offerTier=`CASE WHEN ${offer}='rent' THEN 'EXACT' WHEN ${offer} IN ('rent_or_sale','mixed','rent_and_sale') OR ${this.rentalLanguageSql()} THEN 'PROBABLE' ELSE 'UNKNOWN' END`;
    const filterUnknown=options.minPrice!==undefined||options.maxPrice!==undefined?' OR l.price IS NULL OR l.price<=0':'';
    return filterUnknown?`CASE WHEN (${offerTier})='UNKNOWN' THEN 'UNKNOWN' WHEN (${offerTier})='PROBABLE'${filterUnknown} THEN 'PROBABLE' WHEN (${filterUnknown.replace(/^ OR /,'')}) THEN 'PROBABLE' ELSE 'EXACT' END`:offerTier;
  }

  private cityTierSql(city?: CityKey): string {
    if(!city)return 'NULL';
    const key=city.replace(/'/g,"''");
    const text="lower(COALESCE(l.title,'')||' '||COALESCE(l.description,'')||' '||COALESCE(s.raw_text,'')||' '||COALESCE(l.explicit_location,'')||' '||COALESCE(l.sangkat,'')||' '||COALESCE(p.explicit_location,'')||' '||COALESCE(p.sangkat,'')||' '||COALESCE(p.canonical_address,''))";
    if(city==='siem_reap'){
      const structured="lower(COALESCE(l.explicit_location,'')||' '||COALESCE(l.sangkat,'')||' '||COALESCE(p.explicit_location,'')||' '||COALESCE(p.sangkat,'')||' '||COALESCE(p.canonical_address,'')||' '||COALESCE(json_extract(l.listing_facts_json,'$.explicit_location'),''))";
      const body="lower(COALESCE(l.title,'')||' '||COALESCE(l.description,'')||' '||COALESCE(s.raw_text,''))";
      const exactText=`(${structured} LIKE '%siem reap%' OR ${structured} LIKE '%siemreap%' OR ${body} LIKE '%in siem reap%' OR ${body} LIKE '%located in siem reap%' OR ${body} LIKE '%location: siem reap%' OR ${body} LIKE '%សៀមរាប%')`;
      const local=SIEM_REAP_LOCAL_TERMS.map((term)=>`${text} LIKE '%${term}%'`).join(' OR ');
      return `CASE WHEN l.city='${key}' OR p.city='${key}' OR ${exactText} THEN 'EXACT_CITY' WHEN sr.city='${key}' OR (${local}) THEN 'PROBABLE_CITY' ELSE 'UNKNOWN_CITY' END`;
    }
    const human=key.replace(/_/g,' ');
    return `CASE WHEN l.city='${key}' OR p.city='${key}' OR ${text} LIKE '%${human}%' THEN 'EXACT_CITY' WHEN sr.city='${key}' THEN 'PROBABLE_CITY' ELSE 'UNKNOWN_CITY' END`;
  }

  private cityEvidenceSql(city?: CityKey): string {
    if (city !== 'siem_reap') return 'NULL';
    const text="lower(COALESCE(l.title,'')||' '||COALESCE(l.description,'')||' '||COALESCE(s.raw_text,'')||' '||COALESCE(l.explicit_location,'')||' '||COALESCE(l.sangkat,'')||' '||COALESCE(p.explicit_location,'')||' '||COALESCE(p.sangkat,'')||' '||COALESCE(p.canonical_address,''))";
    const local=SIEM_REAP_LOCAL_TERMS.map((term)=>`${text} LIKE '%${term}%'`).join(' OR ');
    return `CASE WHEN sr.city='siem_reap' AND NOT (${local}) AND COALESCE(l.city,'')<>'siem_reap' AND COALESCE(p.city,'')<>'siem_reap' THEN 'SOURCE_PRIOR_ONLY' ELSE 'LOCAL_EVIDENCE' END`;
  }

  private anyCityLike(field: string, params: Array<string | number>): string {
    return `(${OUT_OF_AREA_TERMS.map((city)=>{params.push(`%${city.toLowerCase()}%`);return `${field} LIKE ?`;}).join(' OR ')})`;
  }

  private toProperty(row: CanonicalRow, detail: boolean): Property {
    const facts=jsonObject(row.listing_facts_json); const raw=detail?jsonObject(row.raw_payload_json):{};
    const payloadListing=jsonObject(raw.listing); const payloadContacts=jsonObject(raw.direct_contact ?? payloadListing.direct_contact ?? raw.contact);
    const city=(nonEmpty(row.projection_city)??'siem_reap') as CityKey;
    const location=nonEmpty(row.explicit_location)??nonEmpty(row.sangkat)??nonEmpty(row.property_explicit_location)??nonEmpty(row.property_sangkat)??nonEmpty(row.canonical_address)??city;
    // Use the same administrative evidence and priority as the SQL location
    // filters; an informal display area ("Sra Ngae area") may be unrecognized
    // even when the listing has a verified sangkat ("Srangae").
    const verifiedSangkat=firstVerifiedSangkat([
      row.explicit_location,row.sangkat,row.property_explicit_location,row.property_sangkat,row.canonical_address,
    ],city);
    const locationKey=verifiedSangkat ? getCanonicalLocationKey(verifiedSangkat.canonicalName,city) : null;
    const media=typeof row.occurrence_media==='string'?row.occurrence_media.split('\n').filter(Boolean):[];
    const gallery=jsonArray(row.hosted_media);
    const verifiedGallery=gallery.length>0 && gallery.every((entry,index)=>{
      if (!entry || typeof entry!=='object' || Array.isArray(entry)) return false;
      const photo=entry as Record<string,unknown>;
      return photo.ordinal===index && photo.photoCount===gallery.length
        && typeof photo.fullHash==='string' && /^[0-9a-f]{64}$/.test(photo.fullHash)
        && typeof photo.thumbHash==='string' && /^[0-9a-f]{64}$/.test(photo.thumbHash);
    });
    const hostedPhotos=verifiedGallery?gallery.map((entry)=>{
      const photo=entry as Record<string,unknown>;
      return hostedMediaUrl(String(detail?photo.fullHash:photo.thumbHash),detail?'full':'thumb',photo.sourceUrl);
    }):[];
    const photos=hostedPhotos.length?hostedPhotos:media.length?media:detail
      ? stringList(raw.photos??payloadListing.photos??raw.image_urls??raw.images).length?stringList(raw.photos??payloadListing.photos??raw.image_urls??raw.images)
        :jsonArray(raw.photoAssets).map((p)=>typeof p==='string'?p:nonEmpty((p as Record<string,unknown>)?.url)).filter((p):p is string=>Boolean(p))
      :[];
    const phones=nonEmpty(row.contact_phone)??nonEmpty(payloadContacts.phone);
    const telegram=nonEmpty(row.contact_telegram)??nonEmpty(payloadContacts.telegram);
    const whatsapp=nonEmpty(payloadContacts.whatsapp);
    const contact={...(phones?{phone:phones}:{}),...(telegram?{telegram}:{}),...(whatsapp?{whatsapp}:{})};
    const originalMapsUrl=nonEmpty(row.source_maps_url);
    const sourceText=[nonEmpty(row.source_title),nonEmpty(row.raw_text)].filter(Boolean).join('\n');
    const sourceLabelledUrl=extractPropertyMapUrlFromText(sourceText);
    // Historical Facebook records may predate the persisted source-map envelope.
    // An author-labelled shortlink can be retained as a link, without a GPS claim.
    const legacyUrl=row.source_type==='FACEBOOK_GROUP' && !originalMapsUrl
      && !nonEmpty(row.source_map_original_url) && sourceLabelledUrl
      ?new URL(sourceLabelledUrl):null;
    const legacyShortlink=legacyUrl && legacyUrl.protocol==='https:' && !legacyUrl.username
      && !legacyUrl.password && !legacyUrl.port && (legacyUrl.hostname==='maps.app.goo.gl'
        || legacyUrl.hostname==='goo.gl' && legacyUrl.pathname.startsWith('/maps/'))
      ?sourceLabelledUrl:null;
    const sourceMapsUrl=originalMapsUrl && isGoogleMapsUrl(originalMapsUrl) && (
      row.source_type==='KHMER24'
      || row.source_type==='FACEBOOK_GROUP' && sourceLabelledUrl===nonEmpty(row.source_map_original_url)
        && (originalMapsUrl===sourceLabelledUrl || isGoogleMapsDestinationUrl(originalMapsUrl))
    )
      ?originalMapsUrl:legacyShortlink;
    const untrustedKhmer24Gps=(lat:unknown,lng:unknown):boolean=>row.source_type==='KHMER24'
      && typeof lat==='number'&&typeof lng==='number'&&isKnownKhmer24AdministrativePin(lat,lng);
    // Prevent a historic district centre from leaking back via a synthesized
    // Maps URL even after the listing fact / property coordinate is suppressed.
    const sourceMapCoords=sourceMapsUrl&&!legacyShortlink?extractCoordinatesFromMapsUrl(sourceMapsUrl):null;
    const sourceMapPin=sourceMapsUrl&&!legacyShortlink?extractPropertyPinCoordinatesFromMapsUrl(sourceMapsUrl):null;
    const mapsUrl=sourceMapCoords&&(!sourceMapPin
      || untrustedKhmer24Gps(sourceMapCoords.latitude,sourceMapCoords.longitude))
      ?null:sourceMapsUrl;
    // Stored facts may be AI-derived, and a canonical property may combine
    // several offers. A precise point requires original source provenance.
    const validGps=(lat:unknown,lng:unknown):boolean=>typeof lat==='number'&&typeof lng==='number'
      &&Number.isFinite(lat)&&Number.isFinite(lng)&&isCoordinateInSanityBounds(lat,lng,city)
      &&!untrustedKhmer24Gps(lat,lng);
    let latitude:number|null=null;let longitude:number|null=null;
    const coordinates: Array<[unknown,unknown]>=[];
    if(row.source_type==='KHMER24'&&row.source_latitude!=null&&row.source_longitude!=null
      && /^-?\d+\.\d{4,}$/.test(String(row.source_latitude))
      && /^-?\d+\.\d{4,}$/.test(String(row.source_longitude))) {
      coordinates.push([Number(row.source_latitude),Number(row.source_longitude)]);
    }
    if(mapsUrl&&sourceMapPin)coordinates.push([sourceMapPin.latitude,sourceMapPin.longitude]);
    for(const [lat,lng] of coordinates){if(validGps(lat,lng)){latitude=lat as number;longitude=lng as number;break;}}
    const title=nonEmpty(row.title)??'Property'; const description=nonEmpty(row.description)??'';
    const sourceUrl=nonEmpty(row.occurrence_source_url)??nonEmpty(row.item_source_url)??nonEmpty(row.canonical_url);
    const postedAt=nonEmpty(row.posted_at)??nonEmpty(row.published_at);
    const updatedAt=nonEmpty(row.occurrence_last_seen_at)??nonEmpty(row.last_seen_at)??'';
    const factAmenities=facts.discovered_amenities??facts.amenities;
    const amenities=Array.isArray(factAmenities)?stringList(factAmenities):stringList(row.amenities);
    const restrictions=stringList(row.restrictions);
    const factsLandmarks=stringList(row.facts_landmarks??facts.landmarks);
    const marketing=stringList(row.facts_marketing_landmarks??facts.marketing_landmarks);
    const electricity=this.utilityFact(facts.electricity_type,facts.electricity_rate??row.electricity_rate,'electricity');
    const water=this.utilityFact(facts.water_type,facts.water_rate??row.water_rate,'water');
    const category=nonEmpty(row.category) as Property['category'];
    const offerType=nonEmpty(row.offer_type)??nonEmpty(facts.offer_type);
    const matchTier=row.match_tier==='EXACT'||row.match_tier==='PROBABLE'||row.match_tier==='UNKNOWN'?row.match_tier:undefined;
    const cityTier=row.city_tier==='EXACT_CITY'||row.city_tier==='PROBABLE_CITY'||row.city_tier==='UNKNOWN_CITY'?row.city_tier:undefined;
    return {
      id:Number(row.id),hash:nonEmpty(row.content_hash)??`canonical:${String(row.id)}`,title,description,price:Number(row.price),...(nonEmpty(row.public_ref)?{public_listing_ref:String(row.public_ref)}:{}),...(matchTier?{match_tier:matchTier}:{}),...(cityTier?{city_tier:cityTier}:{}),...(row.city_evidence==='LOCAL_EVIDENCE'||row.city_evidence==='SOURCE_PRIOR_ONLY'?{city_evidence:row.city_evidence}:{}),
      currency:row.currency==='KHR'?'KHR':'USD',type:offerType==='sale'?'sale':'rent',category,
      bedrooms:row.bedrooms===null?null:Number(row.bedrooms),bathrooms:row.bathrooms===null?null:Number(row.bathrooms),
      deposit:row.deposit_amount===null?null:Number(row.deposit_amount),min_lease:row.min_lease_months===null?null:Number(row.min_lease_months),
      has_pool:typeof facts.has_pool==='boolean'?facts.has_pool:null,location,location_key:locationKey,raw_location:null,
      city,coordinate_precision:latitude!==null&&longitude!==null?'exact':locationKey?'district':'city',maps_url:mapsUrl,
      source_url:sourceUrl,photos,image_phash:null,image_phashes:[],direct_contact:contact,original_url:sourceUrl??'',reports_count:0,
      is_active:row.status==='active' && row.availability_status!=='rented' && row.availability_status!=='removed' ? 1 : 0,
      parsed_at:postedAt??updatedAt,posted_at:postedAt,updated_at:updatedAt,created_at:nonEmpty(row.created_at)??updatedAt,
      electricity,water,cleaning:nonEmpty(facts.cleaning),restrictions,pet_friendly:typeof facts.pet_friendly==='boolean'?facts.pet_friendly:null,
      landmarks:factsLandmarks,marketing_landmarks:marketing,raw_text:nonEmpty(row.raw_text),listing_facts_json:nonEmpty(row.listing_facts_json),
      parse_warnings:[],last_verified_at:nonEmpty(row.last_checked_at),latitude,longitude,
      property_type:nonEmpty(row.property_type)??nonEmpty(row.physical_property_type),amenities,
      ...(row.review_status==='approved'||row.review_status==='pending'||row.review_status==='rejected'?{review_status:row.review_status}:{}),
      // Canonical source listings do not have a legacy moderation state; leave it unknown.
    };
  }

  private utilityFact(kind: unknown, rate: unknown, utility: 'electricity' | 'water'): string | null {
    if(kind==='included')return 'Included'; if(kind==='not_included')return 'Not included';
    if(kind==='state_rate')return `${utility==='electricity'?'EDC (State Rate)':'State Rate'}${rate?` (${String(rate)})`:''}`;
    if(kind==='fixed')return rate?`Fixed Rate (${String(rate)})`:'Fixed Rate';
    return null;
  }
}
