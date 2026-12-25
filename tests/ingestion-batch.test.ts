import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createContainer } from '../src/container';
import { runMigrations } from '../src/database/migrate';
import type { SourceAdapter, SourceRunContext, NormalizedSourceItem } from '../src/modules/parser/ingestion-contracts';
import { FacebookLiveAdapter, Khmer24LiveAdapter, facebookGroupEnvelope } from '../src/modules/parser/live-source-adapters';
import { ReplayAdapter, type ClassifiedReplayPost } from '../src/modules/parser/replay-adapter';
import { RepostClusteringService } from '../src/modules/parser/repost-clustering';
import { CanonicalShadowService } from '../src/modules/parser/canonical-dedupe';
import { sanitizeListingFacts } from '../src/modules/parser/listing-extraction';
import { toLegacyListingExtraction } from '../src/modules/parser/canonical-listing-adapter';
import { collectWeeklySources } from '../src/services/weekly-source-report.service';
import { runBrightDataMediaCycle } from '../src/modules/media/brightdata-hosted-media';

interface FixturePost { id: string; text: string; }

class FixtureAdapter implements SourceAdapter<FixturePost> {
  readonly sourceType = 'FACEBOOK_GROUP' as const;
  constructor(private readonly post: FixturePost) {}
  async *fetchNewItems(_context: SourceRunContext): AsyncIterable<FixturePost> { yield this.post; }
  normalize(post: FixturePost): NormalizedSourceItem<FixturePost> {
    const { createHash } = require('node:crypto') as typeof import('node:crypto');
    return {
      sourceIdentity: { sourceType: 'FACEBOOK_GROUP', externalSourceId: 'siem-reap-rentals',
        name: 'Siem Reap Rentals', url: 'https://facebook.com/groups/siem-reap-rentals', city: 'siem_reap' },
      externalId: post.id, raw: post, rawText: post.text,
      contentHash: createHash('sha256').update(post.text).digest('hex'),
      classification: 'HOUSING_SUPPLY',
    };
  }
}

describe('IngestionService.ingestBatch', () => {
  let db: DatabaseSync;
  let ingestion: ReturnType<typeof createContainer>['ingestionService'];

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    runMigrations(db);
    ingestion = createContainer({ db }).ingestionService;
  });
  afterEach(() => db.close());

  const context = (ingestionMethod: SourceRunContext['ingestionMethod']): SourceRunContext => ({
    runType: 'REPLAY', ingestionMethod, observedAt: '2026-10-07T00:00:00.000Z',
  });

  it('attributes only accepted discovery acquisitions once and binds actual canonical creations', async () => {
    const run = (key: string, at: string, price: number, runType: SourceRunContext['runType'] = 'DISCOVERY') => {
      const adapter = new Khmer24LiveAdapter(async function* () {
        yield { sourceId: 'siem-reap', sourceName: 'Khmer24', classification: 'HOUSING_SUPPLY' as const, listing: {
          title: 'Apartment Wat Bo', description: `For rent $${price} monthly`, raw_text: `Apartment Wat Bo for rent $${price} monthly`,
          source_url: 'https://www.khmer24.com/en/apartment-adid-991126', city: 'siem_reap' as const,
          photos: [], price, currency: 'USD' as const, category: 'apartment' as const,
          property_type: 'Apartment', location: 'Wat Bo', is_real_estate: true,
        }};
      });
      return ingestion.ingestBatch(adapter, { runType, ingestionMethod: 'KHMER24_SCRAPER', observedAt: at,
        ...(runType === 'DISCOVERY' ? { acquisition: { runId: key, batchId: key, acquiredAt: at } } : {}) });
    };
    const first = '2026-12-03T02:00:00.000Z';
    const second = '2026-12-03T06:00:00.000Z';
    expect((await run('first', first, 450)).errors).toEqual([]);
    expect((await run('first', first, 450)).errors).toEqual([]);
    expect((await run('second', second, 450)).errors).toEqual([]);
    expect((await run('stale', first, 999)).errors).toEqual([]);
    expect((await run('manual', second, 450, 'REPLAY')).errors).toEqual([]);
    expect(db.prepare(`SELECT acquisition_run_key,source_change,classification FROM source_acquisition_observations ORDER BY id`).all()).toEqual([
      { acquisition_run_key: 'first', source_change: 'new', classification: 'HOUSING_SUPPLY' },
      { acquisition_run_key: 'second', source_change: 'unchanged', classification: 'HOUSING_SUPPLY' },
    ]);
    const property = db.prepare('SELECT id FROM canonical_properties').get() as { id: number };
    const listing = db.prepare('SELECT id FROM canonical_listings').get() as { id: number };
    expect(db.prepare(`SELECT o.acquisition_run_key,b.entity_type,b.entity_id,b.created_in_run
      FROM source_acquisition_observations o JOIN source_acquisition_bindings b ON b.observation_id=o.id
      ORDER BY o.id,b.entity_type`).all()).toEqual([
      { acquisition_run_key: 'first', entity_type: 'listing', entity_id: listing.id, created_in_run: 1 },
      { acquisition_run_key: 'first', entity_type: 'property', entity_id: property.id, created_in_run: 1 },
      { acquisition_run_key: 'second', entity_type: 'listing', entity_id: listing.id, created_in_run: 0 },
      { acquisition_run_key: 'second', entity_type: 'property', entity_id: property.id, created_in_run: 0 },
    ]);
  });

  it('resolves earlier identical Bright Data discoveries without rewriting the historical report', async () => {
    const deadline = Date.parse('2026-12-06T13:00:00Z');
    const clock = jest.spyOn(Date, 'now');
    const run = async (key: string, at: number, content: string, classification: string) => {
      clock.mockReturnValue(at);
      const post: ClassifiedReplayPost = { id: 'deferred', content, classification,
        groupUrl: 'https://www.facebook.com/groups/123456', photos: [] };
      class FixtureReplay extends ReplayAdapter {
        async *fetchNewItems(): AsyncIterable<ClassifiedReplayPost> { yield post; }
      }
      const result = await ingestion.ingestBatch(new FixtureReplay('not-read'), { runType: 'DISCOVERY',
        ingestionMethod: 'BRIGHTDATA', acquisition: { runId: key, batchId: key, acquiredAt: new Date(at).toISOString() } });
      expect(result.errors).toEqual([]);
    };
    try {
      await run('older-revision', deadline - 4000, 'An earlier post', 'UNCLASSIFIED');
      await run('first', deadline - 3000, 'Unrelated community post', 'UNCLASSIFIED');
      await run('second', deadline - 2000, 'Unrelated community post', 'UNCLASSIFIED');
      const historical = collectWeeklySources(db, deadline);
      expect(historical.brightdata).toMatchObject({ observations: 3, unclassified: 3 });
      await run('resolved', deadline + 1000, 'Unrelated community post', 'IRRELEVANT');
      expect(collectWeeklySources(db, deadline)).toEqual(historical);
      expect(collectWeeklySources(db, deadline + 7 * 86_400_000).lateResolutions)
        .toEqual([{ method: 'BRIGHTDATA', classification: 'IRRELEVANT', count: 2 }]);
      expect(db.prepare('SELECT acquisition_run_key,classification FROM source_acquisition_observations ORDER BY id').all())
        .toEqual([{ acquisition_run_key: 'older-revision', classification: 'UNCLASSIFIED' },
          { acquisition_run_key: 'first', classification: 'IRRELEVANT' },
          { acquisition_run_key: 'second', classification: 'IRRELEVANT' },
          { acquisition_run_key: 'resolved', classification: 'IRRELEVANT' }]);
    } finally { clock.mockRestore(); }
  });

  const khmer24Acquisition = (key: string, at: number, price: number,
    classification: 'UNCLASSIFIED' | 'HOUSING_SUPPLY' = 'UNCLASSIFIED', sellerAddress?: string,
    retrySourceVersion?: SourceRunContext['retrySourceVersion']) => {
    const adapter = new Khmer24LiveAdapter(async function* () {
      yield { sourceId: 'siem-reap', sourceName: 'Khmer24', classification, listing: {
        title: 'Apartment Wat Bo', source_title: 'Apartment Wat Bo', raw_text: 'Apartment for monthly rent in Wat Bo',
        source_text_origin: 'khmer24_json_ld_product' as const,
        source_url: 'https://www.khmer24.com/en/apartment-adid-991129', city: 'siem_reap' as const,
        photos: [], price, currency: 'USD' as const, source_price: price,
        source_price_currency: 'USD' as const, source_price_origin: 'khmer24_json_ld_offer' as const,
        category: 'apartment' as const, property_type: 'Apartment',
        ...(sellerAddress ? { source_location: sellerAddress, source_location_origin: 'khmer24_json_ld_seller_address' as const } : {}),
        ...(classification === 'HOUSING_SUPPLY' ? { is_real_estate: true } : { review_status: 'pending' as const, review_reason: 'LLM extraction unavailable' }),
      }};
    });
    return ingestion.ingestBatch(adapter, { runType: retrySourceVersion ? 'REPARSE' : 'DISCOVERY', ingestionMethod: 'KHMER24_SCRAPER',
      ...(retrySourceVersion ? { retrySourceVersion, observedAt: new Date(at).toISOString() }
        : { acquisition: { runId: key, batchId: key, acquiredAt: new Date(at).toISOString() } }) });
  };

  it('accepts a changed Khmer24 platform price as a distinct retry input with the same source identity', async () => {
    const at = Date.parse('2026-12-03T02:00:00Z');
    const source = () => db.prepare('SELECT id,content_hash,media_hash,retry_input_revision,raw_payload_json,classification FROM source_items').get()!;
    expect((await khmer24Acquisition('old-price', at, 400)).errors).toEqual([]);
    const before = source();
    expect(await khmer24Acquisition('new-price', at + 1000, 600)).toMatchObject({ errors: [], updatedSourceItems: 1, newVersions: 0 });
    expect(source()).toMatchObject({ id: before.id, content_hash: before.content_hash, media_hash: before.media_hash,
      retry_input_revision: Number(before.retry_input_revision) + 1, classification: 'UNCLASSIFIED' });
    expect(JSON.parse(String(source().raw_payload_json)).listing).toMatchObject({ price: 600, source_price: 600 });
    const rejected = await khmer24Acquisition('old-retry', at + 1500, 400, 'HOUSING_SUPPLY', undefined, {
      id: Number(before.id), contentHash: String(before.content_hash), mediaHash: before.media_hash as string | null,
      payload: String(before.raw_payload_json),
    });
    expect(rejected.errors).toHaveLength(1);
    expect(JSON.stringify(rejected.errors)).toContain('Saved source changed during extraction');
    expect(JSON.parse(String(source().raw_payload_json)).listing).toMatchObject({ price: 600, source_price: 600 });
    expect((await khmer24Acquisition('stale-price', at + 500, 400)).errors).toEqual([]);
    expect((await khmer24Acquisition('classified', at + 2000, 600, 'HOUSING_SUPPLY')).errors).toEqual([]);
    expect(db.prepare('SELECT acquisition_run_key,classification FROM source_acquisition_observations ORDER BY id').all()).toEqual([
      { acquisition_run_key: 'old-price', classification: 'UNCLASSIFIED' },
      { acquisition_run_key: 'new-price', classification: 'HOUSING_SUPPLY' },
      { acquisition_run_key: 'classified', classification: 'HOUSING_SUPPLY' },
    ]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM source_items').get()).toEqual({ n: 1 });
  });

  it('does not resolve an earlier Khmer24 price cohort when the price returns to its original value', async () => {
    const at = Date.parse('2026-12-03T02:00:00Z');
    expect((await khmer24Acquisition('first-400', at, 400)).errors).toEqual([]);
    expect((await khmer24Acquisition('second-600', at + 1000, 600)).errors).toEqual([]);
    expect((await khmer24Acquisition('third-400', at + 2000, 400, 'HOUSING_SUPPLY')).errors).toEqual([]);
    expect(db.prepare('SELECT acquisition_run_key,classification FROM source_acquisition_observations ORDER BY id').all()).toEqual([
      { acquisition_run_key: 'first-400', classification: 'UNCLASSIFIED' },
      { acquisition_run_key: 'second-600', classification: 'UNCLASSIFIED' },
      { acquisition_run_key: 'third-400', classification: 'HOUSING_SUPPLY' },
    ]);
    expect((await khmer24Acquisition('fourth-600', at + 3000, 600)).errors).toEqual([]);
    const row = db.prepare('SELECT classification,raw_payload_json FROM source_items').get()!;
    expect(row.classification).toBe('UNCLASSIFIED');
    expect(JSON.parse(String(row.raw_payload_json)).listing).toMatchObject({ price: 600, source_price: 600 });
  });

  it('keeps acquired price metadata when applying a saved Khmer24 extraction', async () => {
    const at = Date.parse('2026-12-03T02:00:00Z');
    expect((await khmer24Acquisition('first', at, 400)).errors).toEqual([]);
    const before = db.prepare('SELECT id,content_hash,media_hash,raw_payload_json FROM source_items').get()!;
    expect((await khmer24Acquisition('retry', at + 1000, 600, 'HOUSING_SUPPLY', undefined, {
      id: Number(before.id), contentHash: String(before.content_hash), mediaHash: before.media_hash as string | null,
      payload: String(before.raw_payload_json),
    })).errors).toEqual([]);
    const row = db.prepare('SELECT classification,raw_payload_json FROM source_items').get()!;
    expect(row.classification).toBe('HOUSING_SUPPLY');
    expect(JSON.parse(String(row.raw_payload_json)).listing).toMatchObject({ price: 600, source_price: 400,
      source_price_currency: 'USD', source_price_origin: 'khmer24_json_ld_offer' });
  });

  it('carries identical Khmer24 discoveries across provenance-only revisions and resolves them after the cutoff', async () => {
    const deadline = Date.parse('2026-12-06T13:00:00Z');
    const clock = jest.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(deadline - 3000);
      expect((await khmer24Acquisition('first', deadline - 3000, 400)).errors).toEqual([]);
      clock.mockReturnValue(deadline - 2000);
      expect((await khmer24Acquisition('same', deadline - 2000, 400)).errors).toEqual([]);
      clock.mockReturnValue(deadline - 1000);
      expect((await khmer24Acquisition('provenance', deadline - 1000, 400, 'UNCLASSIFIED', 'BKK1')).errors).toEqual([]);
      expect(db.prepare('SELECT retry_input_revision FROM source_items').get()).toEqual({ retry_input_revision: 1 });
      const historical = collectWeeklySources(db, deadline);
      expect(historical.khmer24).toMatchObject({ observations: 3, unclassified: 3 });
      clock.mockReturnValue(deadline + 1000);
      expect((await khmer24Acquisition('resolved', deadline + 1000, 400, 'HOUSING_SUPPLY')).errors).toEqual([]);
      expect(collectWeeklySources(db, deadline)).toEqual(historical);
      expect(collectWeeklySources(db, deadline + 7 * 86_400_000).lateResolutions)
        .toEqual([{ method: 'KHMER24_SCRAPER', classification: 'HOUSING_SUPPLY', count: 3 }]);
      expect(db.prepare('SELECT acquisition_run_key,classification FROM source_acquisition_observations ORDER BY id').all()).toEqual([
        ...['first', 'same', 'provenance', 'resolved'].map(acquisition_run_key => ({ acquisition_run_key, classification: 'HOUSING_SUPPLY' })),
      ]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM source_acquisition_bindings').get()).toEqual({ n: 8 });
    } finally { clock.mockRestore(); }
  });

  it('counts delayed acquisitions in the week they are accepted by the database', async () => {
    const deadline = Date.parse('2026-12-06T13:00:00Z');
    const acquiredAt = new Date(deadline - 60_000).toISOString();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(deadline + 1_000);
    try {
      const adapter = new FixtureAdapter({ id: 'late-acquisition', text: 'Apartment for rent' });
      const result = await ingestion.ingestBatch(adapter, { runType: 'DISCOVERY', ingestionMethod: 'BRIGHTDATA',
        acquisition: { runId: 'late-run', batchId: 'late-batch', acquiredAt } });
      expect(result.errors).toEqual([]);
      expect(collectWeeklySources(db, deadline).brightdata.observations).toBe(0);
      const next = collectWeeklySources(db, deadline + 7 * 86_400_000);
      expect(next.brightdata).toMatchObject({ observations: 1, latestAcceptedMs: deadline + 1_000 });
      expect(next.groups).toEqual([expect.objectContaining({ observations: 1, latestAcceptedMs: deadline + 1_000 })]);
      expect(next.acquisitionPairs).toEqual([expect.objectContaining({ runKey: 'late-run', observations: 1 })]);
    } finally { clock.mockRestore(); }
  });

  it('does not assign canonical creations to a report cutoff before the reconciliation transaction', async () => {
    const deadline = Date.parse('2026-12-06T13:00:00Z');
    const acquiredAt = new Date(deadline - 60_000).toISOString();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(deadline - 1_000);
    try {
      const adapter = new Khmer24LiveAdapter(async function* () {
        yield { sourceId: 'siem-reap', sourceName: 'Khmer24', classification: 'HOUSING_SUPPLY' as const, listing: {
          title: 'Apartment Wat Bo', raw_text: 'Apartment Wat Bo for rent $450 monthly',
          source_url: 'https://www.khmer24.com/en/apartment-adid-991128', city: 'siem_reap' as const,
          photos: [], price: 450, currency: 'USD' as const, category: 'apartment' as const,
          property_type: 'Apartment', location: 'Wat Bo', is_real_estate: true,
        }};
        clock.mockReturnValue(deadline + 1_000);
      });
      expect((await ingestion.ingestBatch(adapter, { runType: 'DISCOVERY', ingestionMethod: 'KHMER24_SCRAPER',
        acquisition: { runId: 'late-reconciliation', batchId: 'late-reconciliation', acquiredAt } })).errors).toEqual([]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM source_acquisition_bindings').get()).toEqual({ n: 2 });
      const historical = collectWeeklySources(db, deadline);
      expect(historical.khmer24).toMatchObject({ observations: 1, supply: 1, boundObservations: 0, newProperties: 0, missingHousingBindings: 1 });
      expect(historical.combined).toEqual([]);
      expect(historical.overlap).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  it('retains recovered source facts through Khmer24 ingestion and canonical detail without inventing a pin', async () => {
    const text = 'Villa for rent. Siem Reap, Sala Kamreuk. $1200/month. 2 bedrooms. 3 bathrooms. Washing machines. AC. 1.5 km from Phsar Leu. Land size: 1266 m². Villa area: 234 m². 5 minutes to Pub Street.';
    const facts = sanitizeListingFacts({
      is_supported_listing: true, title_en: 'Villa for Rent', description_en: 'Villa available for monthly rent.',
      property_type: 'Private Villa', city: 'Siem Reap', price: 1200, currency: 'USD',
      marketing_landmarks: ['5 minutes to Pub Street'], landmarks: [], discovered_amenities: [],
    }, text)!;
    const legacy = toLegacyListingExtraction(facts);
    const adapter = new Khmer24LiveAdapter(async function* () {
      yield { sourceId: 'siem-reap', sourceName: 'Khmer24', classification: 'HOUSING_SUPPLY' as const, listing: {
        title: legacy.title_en, description: legacy.description_en, raw_text: text,
        source_url: 'https://www.khmer24.com/en/villa-adid-991124', city: 'siem_reap' as const,
        photos: [], price: legacy.price!, currency: legacy.currency, category: 'house' as const,
        property_type: legacy.property_type!, location: legacy.location ?? undefined,
        bedrooms: legacy.bedrooms ?? undefined, bathrooms: legacy.bathrooms ?? undefined,
        amenities: legacy.discovered_amenities, marketing_landmarks: legacy.marketing_landmarks,
        is_real_estate: legacy.is_real_estate, listing_facts_json: JSON.stringify(facts),
      }};
    });
    const result = await ingestion.ingestBatch(adapter, {
      ...context('KHMER24_SCRAPER'), runType: 'DISCOVERY', observedAt: new Date().toISOString(),
    });
    expect(result.errors).toEqual([]);
    const row = db.prepare('SELECT id,listing_facts_json FROM canonical_listings').get() as { id: number; listing_facts_json: string };
    expect(JSON.parse(row.listing_facts_json)).toMatchObject({
      discovered_amenities: expect.arrayContaining(['air_conditioner', 'washing_machine']),
      landmarks: ['Phsar Leu Market'], marketing_landmarks: ['5 minutes to Pub Street'],
      price: 1200, bedrooms: 2, bathrooms: 3,
    });
    const property = createContainer({ db }).canonicalListingRepo.getPropertyById(row.id, true)!;
    expect(property).toMatchObject({
      price: 120000, bedrooms: 2, bathrooms: 3, latitude: null, longitude: null,
      amenities: expect.arrayContaining(['air_conditioner', 'washing_machine']),
      landmarks: ['Phsar Leu Market'], marketing_landmarks: ['5 minutes to Pub Street'],
    });
    expect(property.description).toContain('Plot area: 1266 m²');
    expect(property.description).toContain('Building area: 234 m²');
    expect(property.description).toContain('1.5 km from Phsar Leu Market');
  });

  it('refreshes the same canonical listing when verified amenities change or become explicitly empty', async () => {
    const run = (text: string, observedAt: string) => {
      const facts = sanitizeListingFacts({
        is_supported_listing: true, title_en: 'Apartment Wat Bo', description_en: 'Apartment for monthly rent.',
        property_type: 'Apartment', city: 'Siem Reap', price: 450, currency: 'USD',
        landmarks: [], marketing_landmarks: [], discovered_amenities: [],
      }, text)!;
      const adapter = new Khmer24LiveAdapter(async function* () {
        yield { sourceId: 'siem-reap', sourceName: 'Khmer24', classification: 'HOUSING_SUPPLY' as const, listing: {
          title: facts.title_en, description: facts.description_en, raw_text: text,
          source_url: 'https://www.khmer24.com/en/apartment-adid-991125', city: 'siem_reap' as const,
          photos: [], price: 450, currency: 'USD' as const, category: 'apartment' as const,
          property_type: 'Apartment', location: 'Wat Bo', amenities: facts.discovered_amenities,
          is_real_estate: true, listing_facts_json: JSON.stringify(facts),
        }};
      });
      return ingestion.ingestBatch(adapter, { ...context('KHMER24_SCRAPER'), runType: 'DISCOVERY', observedAt });
    };
    const base = 'Apartment Wat Bo for rent. $450/month. 2 bedrooms. 2 bathrooms.';
    await run(`${base} AC.`, '2026-10-07T00:00:00Z');
    const initial = db.prepare('SELECT id,amenities FROM canonical_listings').get() as { id: number; amenities: string };
    expect(JSON.parse(initial.amenities)).toEqual(['air_conditioner']);
    const update = await run(`${base} Washing machines.`, '2026-10-08T00:00:00Z');
    expect(update).toMatchObject({ updatedSourceItems: 1, canonicalBindingsUpdated: 1 });
    const repo = createContainer({ db }).canonicalListingRepo;
    expect(repo.getPropertyById(initial.id, true)?.amenities).toEqual(['washing_machine']);
    expect(db.prepare('SELECT id,amenities FROM canonical_listings').get()).toEqual({ id: initial.id, amenities: '["washing_machine"]' });
    const empty = await run(`${base} AC: unavailable. Washing machine: none.`, '2026-10-09T00:00:00Z');
    expect(empty).toMatchObject({ updatedSourceItems: 1, canonicalBindingsUpdated: 1 });
    expect(repo.getPropertyById(initial.id, true)?.amenities).toEqual([]);
    expect(db.prepare('SELECT id,amenities FROM canonical_listings').get()).toEqual({ id: initial.id, amenities: '[]' });
  });

  it('attributes a failed pre-write enrichment to its source in processing run metrics', async () => {
    const adapter = new FacebookLiveAdapter(async function* () {
      yield facebookGroupEnvelope({
        source_url: 'https://www.facebook.com/groups/654321/posts/999888/',
        raw_text: 'Apartment available for rent', city: 'siem_reap', photos: [],
      }, { name: 'Siem Reap Rentals', url: 'https://www.facebook.com/groups/654321/' });
    }, async () => { throw new Error('Transient extraction failure'); });

    const result = await ingestion.ingestBatch(adapter, { ...context('CAMOUFOX'), runType: 'DISCOVERY' });
    expect(result.runId).toBeDefined();
    expect(result.errors).toEqual([{ externalId: '999888', message: 'Transient extraction failure' }]);
    expect(db.prepare(`SELECT items_input,items_processed,items_success,items_failed,status
      FROM processing_runs WHERE id=?`).get(result.runId!)).toMatchObject({
      items_input: 1, items_processed: 0, items_success: 0, items_failed: 1, status: 'failed',
    });
    expect(db.prepare(`SELECT records_input,records_success,records_failed
      FROM processing_run_sources WHERE processing_run_id=?`).all(result.runId!)).toEqual([
      { records_input: 1, records_success: 0, records_failed: 1 },
    ]);
  });

  it('marks persisted source items with pending enrichment as failed for replay', async () => {
    const adapter = new FacebookLiveAdapter(async function* () {
      yield facebookGroupEnvelope({
        source_url: 'https://www.facebook.com/groups/654321/posts/999889/',
        raw_text: 'Apartment in Siem Reap, $600/month', city: 'siem_reap', photos: [],
      }, { name: 'Siem Reap Rentals', url: 'https://www.facebook.com/groups/654321/' });
    }, async (_raw, normalized) => ({ ...normalized, processingError: 'Extraction temporarily unavailable' }));

    const result = await ingestion.ingestBatch(adapter, { ...context('CAMOUFOX'), runType: 'DISCOVERY' });
    expect(result.items).toEqual([expect.objectContaining({ externalId: '999889', status: 'error' })]);
    expect(result).toMatchObject({ processedItems: 1, newSourceItems: 1 });
    expect(result.errors).toEqual([{ externalId: '999889', message: 'Extraction temporarily unavailable' }]);
    expect(db.prepare('SELECT COUNT(*) n FROM source_items WHERE external_id = ?').get('999889'))
      .toEqual({ n: 1 });
    expect(db.prepare('SELECT items_success, items_failed FROM processing_runs WHERE id = ?').get(result.runId!))
      .toMatchObject({ items_success: 0, items_failed: 1 });
  });

  it('persists and reconciles Khmer24 room counts without losing them on a partial refresh', async () => {
    const adapter = (rawText:string, rooms?:{bedrooms:number; bathrooms:number}, fromJson?:{bedrooms:number; bathrooms:number}) =>
      new Khmer24LiveAdapter(async function* () {
        yield {sourceId:'siem-reap',sourceName:'Khmer24',classification:'HOUSING_SUPPLY' as const,listing:{
          title:'Apartment Wat Bo',description:'For rent $450 monthly',raw_text:rawText,
          source_url:'https://www.khmer24.com/en/apartment-adid-991123',city:'siem_reap' as const,
          photos:[],price:450,currency:'USD' as const,category:'apartment' as const,property_type:'Apartment',
          ...rooms,listing_facts_json:JSON.stringify({title_en:'Apartment Wat Bo',description_en:'For rent $450 monthly',
            price:450,currency:'USD',category:'apartment',property_type:'Apartment',city:'siem_reap',sangkat:'Wat Bo',offer_type:'rent',...fromJson}),
        }};
      });
    const run = (rawText:string, rooms?:{bedrooms:number; bathrooms:number}, fromJson?:{bedrooms:number; bathrooms:number},
      observedAt='2026-10-07T00:00:00Z') => ingestion.ingestBatch(adapter(rawText,rooms,fromJson),{...context('KHMER24_SCRAPER'),runType:'DISCOVERY',observedAt});

    await run('Apartment Wat Bo for rent $450 3 bedrooms 2 bathrooms',undefined,{bedrooms:3,bathrooms:2});
    const initial = db.prepare('SELECT id,property_id,bedrooms,bathrooms,listing_facts_json FROM canonical_listings').get() as {
      id:number;property_id:number;bedrooms:number|null;bathrooms:number|null;listing_facts_json:string;
    };
    expect(initial).toMatchObject({bedrooms:3,bathrooms:2});
    expect(JSON.parse(initial.listing_facts_json)).toMatchObject({bedrooms:3,bathrooms:2});

    const updated = await run('Apartment Wat Bo for rent $450 now 4 bedrooms 3 bathrooms',{bedrooms:4,bathrooms:3},
      {bedrooms:3,bathrooms:2},'2026-10-08T00:00:00Z');
    expect(updated).toMatchObject({updatedSourceItems:1,canonicalBindingsUpdated:1});
    expect(db.prepare('SELECT id,property_id,bedrooms,bathrooms FROM canonical_listings').get()).toEqual({
      id:initial.id,property_id:initial.property_id,bedrooms:4,bathrooms:3,
    });

    const partial = await run('Apartment Wat Bo for rent $450 refresh missing room counts',undefined,undefined,'2026-10-09T00:00:00Z');
    expect(partial).toMatchObject({updatedSourceItems:1,canonicalBindingsUpdated:1});
    const after = db.prepare('SELECT id,property_id,bedrooms,bathrooms,listing_facts_json FROM canonical_listings').get() as typeof initial;
    expect(after).toMatchObject({id:initial.id,property_id:initial.property_id,bedrooms:4,bathrooms:3});
    expect(JSON.parse(after.listing_facts_json)).toMatchObject({bedrooms:4,bathrooms:3});
    expect(db.prepare('SELECT COUNT(*) n FROM canonical_listing_source_occurrences WHERE is_current=1').get()).toEqual({n:1});
  });

  it('publishes a newly verified Khmer24 map pin without a text/media edit or extra AI processing', async () => {
    let aiCalls = 0;
    const ingest = (latitude?: number, longitude?: number, observedAt = '2026-10-07T00:00:00Z',
      mapUrl: string | null | undefined = latitude != null && longitude != null
        ? `https://www.google.com/maps?q=${latitude},${longitude}` : undefined,
      rawText = 'Villa for $700 monthly 3 bedrooms 4 bathrooms') =>
      ingestion.ingestBatch(new Khmer24LiveAdapter(async function* () {
        yield { sourceId: 'siem-reap', sourceName: 'Khmer24', classification: 'HOUSING_SUPPLY' as const,
          listing: { title: 'Villa for rent in Sala Kamreuk', description: 'Villa for $700 monthly',
            raw_text: rawText,
            source_url: 'https://www.khmer24.com/en/villa-for-rent-adid-14071624',
            city: 'siem_reap' as const, location: 'Sala Kamreuk', price: 700, currency: 'USD' as const,
            category: 'house' as const, property_type: 'Villa', bedrooms: 3, bathrooms: 4,
            photos: ['https://example.com/villa.jpg'], latitude, longitude,
            maps_url: mapUrl ?? undefined,
            listing_facts_json: JSON.stringify({ offer_type: 'rent', sangkat: 'Sala Kamreuk' }),
          },
        };
      }, async (_raw, item) => { aiCalls++; return item; }),
      { ...context('KHMER24_SCRAPER'), runType: 'DISCOVERY', observedAt });

    const first = await ingest();
    expect(first.newSourceItems).toBe(1);
    const initial = db.prepare('SELECT id,listing_facts_json FROM canonical_listings').get() as {id:number;listing_facts_json:string};
    expect(JSON.parse(initial.listing_facts_json).latitude).toBeUndefined();
    const added = await ingest(13.360123, 103.862345, '2026-10-08T00:00:00Z');
    expect(added).toMatchObject({ unchangedSourceItems: 1, canonicalBindingsUpdated: 1 });
    let row = db.prepare('SELECT id,listing_facts_json FROM canonical_listings').get() as typeof initial;
    expect(row.id).toBe(initial.id);
    expect(JSON.parse(row.listing_facts_json)).toMatchObject({
      latitude: 13.360123, longitude: 103.862345,
      maps_url: 'https://www.google.com/maps?q=13.360123,103.862345',
    });
    expect(JSON.parse((db.prepare('SELECT raw_payload_json FROM source_items').get() as { raw_payload_json: string })
      .raw_payload_json).listingExtraction.maps_url).toBe('https://www.google.com/maps?q=13.360123,103.862345');
    const absent = await ingest(undefined, undefined, '2026-10-09T00:00:00Z');
    expect(absent).toMatchObject({ unchangedSourceItems: 1, canonicalBindingsUpdated: 0 });
    row = db.prepare('SELECT id,listing_facts_json FROM canonical_listings').get() as typeof initial;
    expect(JSON.parse(row.listing_facts_json)).toMatchObject({
      latitude: 13.360123, longitude: 103.862345,
      maps_url: 'https://www.google.com/maps?q=13.360123,103.862345',
    });
    expect(JSON.parse((db.prepare('SELECT raw_payload_json FROM source_items').get() as { raw_payload_json: string })
      .raw_payload_json).listingExtraction.maps_url).toBe('https://www.google.com/maps?q=13.360123,103.862345');
    const moved = await ingest(13.360223, 103.862445, '2026-10-10T00:00:00Z');
    expect(moved).toMatchObject({ unchangedSourceItems: 1, canonicalBindingsUpdated: 1 });
    row = db.prepare('SELECT id,listing_facts_json FROM canonical_listings').get() as typeof initial;
    expect(JSON.parse(row.listing_facts_json)).toMatchObject({
      latitude: 13.360223, longitude: 103.862445,
      maps_url: 'https://www.google.com/maps?q=13.360223,103.862445',
    });
    expect(JSON.parse((db.prepare('SELECT raw_payload_json FROM source_items').get() as { raw_payload_json: string })
      .raw_payload_json).listingExtraction.maps_url).toBe('https://www.google.com/maps?q=13.360223,103.862445');
    const stale = await ingest(13.123456, 103.123456, '2026-10-09T12:00:00Z');
    expect(stale).toMatchObject({ unchangedSourceItems: 1, canonicalBindingsUpdated: 0 });
    row = db.prepare('SELECT id,listing_facts_json FROM canonical_listings').get() as typeof initial;
    expect(JSON.parse(row.listing_facts_json)).toMatchObject({
      latitude: 13.360223, longitude: 103.862445,
      maps_url: 'https://www.google.com/maps?q=13.360223,103.862445',
    });
    expect(JSON.parse((db.prepare('SELECT raw_payload_json FROM source_items').get() as { raw_payload_json: string })
      .raw_payload_json).listingExtraction).toMatchObject({
        latitude: 13.360223, longitude: 103.862445,
        maps_url: 'https://www.google.com/maps?q=13.360223,103.862445',
      });
    const changedWithoutLink = await ingest(13.360323, 103.862545, '2026-10-11T00:00:00Z', '');
    expect(changedWithoutLink).toMatchObject({ unchangedSourceItems: 1, canonicalBindingsUpdated: 1 });
    row = db.prepare('SELECT id,listing_facts_json FROM canonical_listings').get() as typeof initial;
    const factsWithoutLink = JSON.parse(row.listing_facts_json);
    expect(factsWithoutLink).toMatchObject({ latitude: 13.360323, longitude: 103.862545 });
    expect(factsWithoutLink.maps_url).toBeUndefined();
    expect(JSON.parse((db.prepare('SELECT raw_payload_json FROM source_items').get() as { raw_payload_json: string })
      .raw_payload_json).listingExtraction.maps_url).toBeUndefined();
    expect(aiCalls).toBe(1);
    expect(db.prepare('SELECT COUNT(*) n FROM source_item_versions').get()).toEqual({ n: 1 });

    const newlyLinked = await ingest(13.360323, 103.862545, '2026-10-12T00:00:00Z',
      'https://www.google.com/maps?q=13.360323,103.862545');
    expect(newlyLinked).toMatchObject({ unchangedSourceItems: 1, canonicalBindingsUpdated: 1 });
    row = db.prepare('SELECT id,listing_facts_json FROM canonical_listings').get() as typeof initial;
    expect(row.id).toBe(initial.id);
    expect(JSON.parse(row.listing_facts_json).maps_url)
      .toBe('https://www.google.com/maps?q=13.360323,103.862545');
    expect(aiCalls).toBe(1);
    expect(db.prepare('SELECT COUNT(*) n FROM source_item_versions').get()).toEqual({ n: 1 });

    const temporaryLinkOmission = await ingest(13.360323, 103.862545, '2026-10-12T12:00:00Z', null);
    expect(temporaryLinkOmission).toMatchObject({ unchangedSourceItems: 1 });
    row = db.prepare('SELECT id,listing_facts_json FROM canonical_listings').get() as typeof initial;
    expect(JSON.parse(row.listing_facts_json).maps_url)
      .toBe('https://www.google.com/maps?q=13.360323,103.862545');
    expect(JSON.parse((db.prepare('SELECT raw_payload_json FROM source_items').get() as { raw_payload_json: string })
      .raw_payload_json).listingExtraction.maps_url)
      .toBe('https://www.google.com/maps?q=13.360323,103.862545');

    const editedWithoutPin = await ingest(undefined, undefined, '2026-10-13T00:00:00Z', undefined,
      'Villa for $700 monthly 3 bedrooms 4 bathrooms, updated description');
    expect(editedWithoutPin.newVersions).toBe(1);
    expect(JSON.parse((db.prepare('SELECT raw_payload_json FROM source_items').get() as { raw_payload_json: string })
      .raw_payload_json).listingExtraction).toMatchObject({
        latitude: 13.360323, longitude: 103.862545,
        maps_url: 'https://www.google.com/maps?q=13.360323,103.862545',
      });
    const editedListing = db.prepare('SELECT listing_facts_json FROM canonical_listings').get() as { listing_facts_json: string };
    expect(JSON.parse(editedListing.listing_facts_json)).toMatchObject({
      latitude: 13.360323, longitude: 103.862545,
      maps_url: 'https://www.google.com/maps?q=13.360323,103.862545',
    });
  });

  it('accepts a corrected Khmer24 pin on same-hash unclassified rediscovery while retaining facts and moderation', async () => {
    const ingest = (latitude: number, longitude: number, observedAt: string, classified: boolean) =>
      ingestion.ingestBatch(new Khmer24LiveAdapter(async function* () {
        yield { sourceId: 'siem-reap', sourceName: 'Khmer24',
          classification: classified ? 'HOUSING_SUPPLY' as const : 'UNCLASSIFIED' as const,
          listing: { title: 'Villa in Sala Kamreuk', description: 'Villa for $700 monthly',
            raw_text: 'Villa for $700 monthly 3 bedrooms 4 bathrooms',
            source_url: 'https://www.khmer24.com/en/villa-for-rent-adid-14071625',
            city: 'siem_reap' as const, photos: ['https://example.com/villa.jpg'],
            latitude, longitude, maps_url: `https://www.google.com/maps?q=${latitude},${longitude}`,
            ...(classified ? { location: 'Sala Kamreuk', price: 700, currency: 'USD' as const,
              category: 'house' as const, property_type: 'Villa', bedrooms: 3, bathrooms: 4,
              listing_facts_json: JSON.stringify({ offer_type: 'rent', sangkat: 'Sala Kamreuk' }),
            } : { review_reason: 'LLM extraction unavailable' }),
          },
        };
      }), { ...context('KHMER24_SCRAPER'), runType: 'DISCOVERY', observedAt });

    expect((await ingest(13.360123, 103.862345, '2026-10-07T00:00:00Z', true)).errors).toEqual([]);
    const source = () => db.prepare('SELECT id,classification,content_hash,media_hash,retry_input_revision,raw_payload_json FROM source_items').get()!;
    const before = source();
    const { id } = db.prepare('SELECT id FROM canonical_listings').get() as { id: number };
    db.prepare("UPDATE canonical_listing_moderation SET review_status='pending', review_reason='Geography hold', decision_origin='EXPLICIT_CANONICAL' WHERE listing_id=?").run(id);
    const moderation = db.prepare('SELECT * FROM canonical_listing_moderation WHERE listing_id=?').get(id);

    const corrected = await ingest(13.360223, 103.862445, '2026-10-08T00:00:00Z', false);
    expect(corrected.errors).toEqual([]);
    const after = source();
    const pin = { latitude: 13.360223, longitude: 103.862445,
      maps_url: 'https://www.google.com/maps?q=13.360223,103.862445' };
    const payload = JSON.parse(String(after.raw_payload_json));
    expect(payload.listing).toMatchObject({ ...pin, price: 700, bedrooms: 3, bathrooms: 4 });
    expect(payload.listingExtraction).toMatchObject(pin);
    expect(after).toMatchObject({ id: before.id, classification: 'HOUSING_SUPPLY',
      content_hash: before.content_hash, media_hash: before.media_hash,
      retry_input_revision: Number(before.retry_input_revision) + 1 });
    expect(corrected).toMatchObject({ unchangedSourceItems: 1, newVersions: 0, canonicalBindingsUpdated: 1 });
    const repo = createContainer({ db }).canonicalListingRepo;
    expect(repo.getPropertyById(id, true)).toMatchObject({ ...pin, price: 70000, bedrooms: 3, bathrooms: 4 });
    expect(repo.getPropertyById(id)).toBeFalsy();
    expect(db.prepare('SELECT * FROM canonical_listing_moderation WHERE listing_id=?').get(id)).toEqual(moderation);
    expect(db.prepare('SELECT COUNT(*) n FROM source_item_versions').get()).toEqual({ n: 1 });

    await ingest(13.360123, 103.862345, '2026-10-07T12:00:00Z', false);
    expect(source()).toEqual(after);
    await ingest(13.360223, 103.862445, '2026-10-09T00:00:00Z', false);
    expect(source()).toEqual(after);
  });

  it('keeps one source item and preserves the previous version after an edit', async () => {
    const first = await ingestion.ingestBatch(new FixtureAdapter({ id: '123', text: 'For rent $400' }), context('REPLAY'));
    const second = await ingestion.ingestBatch(new FixtureAdapter({ id: '123', text: 'For rent $350' }), {
      ...context('REPLAY'), observedAt: '2026-10-07T01:00:00.000Z',
    });
    expect(first.newSourceItems).toBe(1);
    expect(second.updatedSourceItems).toBe(1);
    expect(db.prepare('SELECT COUNT(*) count FROM source_items').get()).toEqual({ count: 1 });
    const versions = db.prepare('SELECT raw_text FROM source_item_versions ORDER BY id').all();
    expect(versions).toEqual([{ raw_text: 'For rent $400' }, { raw_text: 'For rent $350' }]);
    const lastSeen = db.prepare('SELECT last_seen_at FROM source_items').get() as { last_seen_at: string };
    expect(lastSeen.last_seen_at).toBe('2026-10-07T01:00:00.000Z');
  });

  it('keeps bounded discovery writes scoped for five new and five unchanged items', async () => {
    const posts = Array.from({ length: 10 }, (_, index) => ({
      id: `scope-${index + 1}`,
      text: `Apartment for rent $${400 + index} in Wat Bo, Siem Reap, property code SCOPE-${index + 1}`,
    }));
    const adapter = (items: FixturePost[]) => new (class implements SourceAdapter<FixturePost> {
      readonly sourceType = 'FACEBOOK_GROUP' as const;
      async *fetchNewItems(): AsyncIterable<FixturePost> { yield* items; }
      normalize(post: FixturePost) {
        const { createHash } = require('node:crypto') as typeof import('node:crypto');
        return { sourceIdentity: { sourceType: 'FACEBOOK_GROUP' as const, externalSourceId: 'scope-group',
          name: 'Scope Group', url: 'https://facebook.com/groups/scope-group', city: 'siem_reap' as const },
          externalId: post.id, raw: post, rawText: post.text,
          contentHash: createHash('sha256').update(post.text).digest('hex'), classification: 'HOUSING_SUPPLY' as const };
      }
    })();

    await ingestion.ingestBatch(adapter(posts.slice(0, 5)), { ...context('REPLAY'), runType: 'DISCOVERY' });
    const beforeOccurrences = db.prepare(`SELECT source_item_id,listing_id,is_current,updated_at FROM canonical_listing_source_occurrences
      ORDER BY source_item_id`).all();
    const beforeVersions = db.prepare('SELECT source_item_id,COUNT(*) AS n FROM source_item_versions GROUP BY source_item_id ORDER BY source_item_id').all();
    const beforeDecisions = db.prepare('SELECT * FROM dedupe_decisions ORDER BY id').all();
    const beforeLegacy = db.prepare('SELECT COUNT(*) AS n FROM properties').get();

    const result = await ingestion.ingestBatch(adapter(posts), {
      ...context('REPLAY'), runType: 'DISCOVERY', observedAt: '2026-10-08T00:00:00.000Z',
    });

    expect(result.newSourceItems).toBe(5);
    expect(result.unchangedSourceItems).toBe(5);
    expect(result.newVersions).toBe(5);
    expect(result.globalCanonicalRuns).toBe(0);
    expect(result.scopedCanonicalRuns).toBe(1);
    expect(result.mutationReport.unexpectedGlobalWrites).toBe(0);
    expect(db.prepare(`SELECT source_item_id,listing_id,is_current,updated_at FROM canonical_listing_source_occurrences
      WHERE source_item_id<=5 ORDER BY source_item_id`).all()).toEqual(beforeOccurrences);
    expect(db.prepare('SELECT source_item_id,COUNT(*) AS n FROM source_item_versions GROUP BY source_item_id ORDER BY source_item_id').all())
      .toEqual([...beforeVersions, ...Array.from({ length: 5 }, (_, i) => ({ source_item_id: i + 6, n: 1 }))]);
    expect(db.prepare('SELECT * FROM dedupe_decisions ORDER BY id').all()).toEqual(beforeDecisions);
    expect(db.prepare('SELECT COUNT(*) AS n FROM properties').get()).toEqual(beforeLegacy);

    const beforeCanonical = {
      properties: db.prepare('SELECT COUNT(*) AS n FROM canonical_properties').get(),
      listings: db.prepare('SELECT COUNT(*) AS n FROM canonical_listings').get(),
      occurrences: db.prepare('SELECT COUNT(*) AS n FROM canonical_listing_source_occurrences').get(),
    };
    const identical = await ingestion.ingestBatch(adapter(posts), {
      ...context('REPLAY'), runType: 'DISCOVERY', observedAt: '2026-10-09T00:00:00.000Z',
    });
    expect(identical.newSourceItems).toBe(0);
    expect(identical.updatedSourceItems).toBe(0);
    expect(identical.unchangedSourceItems).toBe(10);
    expect(identical.newVersions).toBe(0);
    expect(identical.scopedCanonicalRuns).toBe(0);
    expect(identical.mutationReport.directWrites.identifierSetsReplaced).toBe(0);
    expect(db.prepare('SELECT * FROM dedupe_decisions ORDER BY id').all()).toEqual(beforeDecisions);
    expect(db.prepare('SELECT COUNT(*) AS n FROM source_item_versions').get()).toEqual({ n: 10 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM canonical_properties').get()).toEqual(beforeCanonical.properties);
    expect(db.prepare('SELECT COUNT(*) AS n FROM canonical_listings').get()).toEqual(beforeCanonical.listings);
    expect(db.prepare('SELECT COUNT(*) AS n FROM canonical_listing_source_occurrences').get()).toEqual(beforeCanonical.occurrences);
    expect(db.prepare('SELECT DISTINCT last_seen_at FROM canonical_listing_source_occurrences').all())
      .toEqual([{ last_seen_at: '2026-10-09T00:00:00.000Z' }]);
  });

  it('rolls back source, version, identifier, repost, and canonical writes when atomic reconciliation fails', async () => {
    const failOnce = jest.spyOn(CanonicalShadowService.prototype, 'reconcileSourceItemsScoped')
      .mockImplementationOnce(() => { throw new Error('simulated scoped reconciliation failure'); });
    await expect(ingestion.ingestBatch(new FixtureAdapter({ id: 'atomic-1',
      text: '2BR apartment Wat Bo for rent $400 monthly property code ATOMIC-1' }), {
      ...context('BRIGHTDATA'), runType: 'DISCOVERY', atomicDbStage: true,
    })).rejects.toThrow('simulated scoped reconciliation failure');
    expect(db.prepare('SELECT COUNT(*) AS n FROM source_items').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM source_item_versions').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM source_item_identifiers').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM dedupe_clusters').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM canonical_properties').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM canonical_listings').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM canonical_listing_source_occurrences').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM processing_runs').get()).toEqual({ n: 0 });
    failOnce.mockRestore();
  });

  it('retains failed-item reasons when an atomic batch rolls back', async () => {
    const adapter = new FixtureAdapter({ id: 'atomic-error', text: 'Apartment for rent' });
    jest.spyOn(adapter, 'normalize').mockImplementation(() => { throw new Error('fixture failure reason'); });
    await expect(ingestion.ingestBatch(adapter, {
      ...context('BRIGHTDATA'), runType: 'DISCOVERY', atomicDbStage: true,
    })).rejects.toMatchObject({ name: 'AtomicIngestionError', errors: [{ message: 'fixture failure reason' }] });
    expect(db.prepare('SELECT COUNT(*) AS n FROM source_items').get()).toEqual({ n: 0 });
  });

  it('does not roll back an unrelated same-connection write when atomic ingestion fails', async () => {
    db.exec('CREATE TABLE unrelated_write (id INTEGER PRIMARY KEY)');
    const adapter = new FixtureAdapter({ id: 'atomic-isolation', text: '2BR apartment Wat Bo for rent $400' });
    const normalize = adapter.normalize.bind(adapter);
    let unrelatedWrite: Promise<void> | undefined;
    jest.spyOn(adapter, 'normalize').mockImplementation(raw => {
      unrelatedWrite = Promise.resolve().then(() => { db.exec('INSERT INTO unrelated_write VALUES (1)'); });
      return normalize(raw);
    });
    const failOnce = jest.spyOn(CanonicalShadowService.prototype, 'reconcileSourceItemsScoped')
      .mockImplementationOnce(() => { throw new Error('simulated scoped reconciliation failure'); });
    try {
      await expect(ingestion.ingestBatch(adapter, {
        ...context('BRIGHTDATA'), runType: 'DISCOVERY', atomicDbStage: true,
      })).rejects.toThrow('simulated scoped reconciliation failure');
      await unrelatedWrite;
      expect(db.prepare('SELECT id FROM unrelated_write').all()).toEqual([{ id: 1 }]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM source_items').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM processing_runs').get()).toEqual({ n: 0 });
    } finally { failOnce.mockRestore(); }
  });

  it('returns mutation diagnostics and rolls back an unexpected alias write', async () => {
    await ingestion.ingestBatch(new FixtureAdapter({ id: 'guard-existing', text: 'Apartment for rent $700 in Wat Bo, property code EXISTING-1' }), {
      ...context('REPLAY'), runType: 'DISCOVERY',
    });
    const unrelatedListing = (db.prepare('SELECT id FROM canonical_listings').get() as { id: number }).id;
    const unrelatedSourceItem = (db.prepare("SELECT id FROM source_items WHERE external_id='guard-existing'").get() as { id: number }).id;
    const prototype = CanonicalShadowService.prototype as unknown as { persist: (...args: any[]) => unknown };
    const originalPersist = prototype.persist;
    const guardSpy = jest.spyOn(prototype, 'persist').mockImplementation(function (this: CanonicalShadowService, ...args: any[]) {
      const result = originalPersist.apply(this, args);
      db.prepare(`INSERT INTO canonical_listing_aliases(namespace,alias,listing_id)
        VALUES('public_listing_ref','unexpected-guard-alias',?)`).run(unrelatedListing);
      db.prepare(`INSERT INTO dedupe_decisions(candidate_a_type,candidate_a_id,candidate_b_type,candidate_b_id,
        decision,property_score,listing_score,reasons_json,details_json,algorithm_version)
        VALUES('SOURCE_ITEM',?, 'SOURCE_ITEM',999999,'DIFFERENT_PROPERTY',0,0,'[]','{}','canonical-dedupe-v1')`).run(unrelatedSourceItem);
      db.prepare(`INSERT INTO media_assets(source_item_id,source_url,normalized_url,first_seen_at,last_seen_at)
        VALUES(?,?,?,?,?)`).run(unrelatedSourceItem,'https://media.example/unexpected.jpg','https://media.example/unexpected.jpg',
          '2026-10-07T00:00:00.000Z','2026-10-07T00:00:00.000Z');
      const mediaId = (db.prepare("SELECT id FROM media_assets WHERE normalized_url='https://media.example/unexpected.jpg'").get() as { id: number }).id;
      db.prepare(`INSERT INTO media_asset_source_occurrences(media_asset_id,source_item_id,listing_id,property_id)
        VALUES(?,?,?,(SELECT property_id FROM canonical_listings WHERE id=?))`).run(mediaId,unrelatedSourceItem,unrelatedListing,unrelatedListing);
      return result;
    });

    let caught: unknown;
    try {
      await ingestion.ingestBatch(new FixtureAdapter({ id: 'guard-target', text: 'Room for rent $250 in Sla Kram, property code TARGET-2' }), {
        ...context('REPLAY'), runType: 'DISCOVERY', atomicDbStage: true,
      });
    } catch (error) { caught = error; }

    expect(caught).toMatchObject({ name: 'ScopedMutationViolationError' });
    expect((caught as { report?: { unexpectedWrites?: Array<{ table: string; key: string }> } }).report?.unexpectedWrites)
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ table: 'canonical_listing_aliases', key: 'public_listing_ref:unexpected-guard-alias' }),
        expect.objectContaining({ table: 'dedupe_decisions' }),
        expect.objectContaining({ table: 'media_assets' }),
        expect.objectContaining({ table: 'media_asset_source_occurrences' }),
      ]));
    expect(db.prepare("SELECT COUNT(*) AS n FROM canonical_listing_aliases WHERE alias='unexpected-guard-alias'").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM dedupe_decisions WHERE candidate_b_id=999999").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM media_assets WHERE normalized_url='https://media.example/unexpected.jpg'").get()).toEqual({ n: 0 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM media_asset_source_occurrences mo JOIN media_assets ma ON ma.id=mo.media_asset_id
      WHERE ma.normalized_url='https://media.example/unexpected.jpg'`).get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM source_items WHERE external_id='guard-target'").get()).toEqual({ n: 0 });
    guardSpy.mockRestore();
  });

  it('detects an unrelated listing mutation during bound reconciliation and rolls back the batch', async () => {
    const target = new FixtureAdapter({ id: 'bound-target', text: 'Apartment for rent $700 in Wat Bo, property code BOUND-1' });
    const unrelated = new FixtureAdapter({ id: 'bound-unrelated', text: 'House for rent $1200 in Sla Kram, property code BOUND-2' });
    await ingestion.ingestBatch(target, { ...context('REPLAY'), runType: 'DISCOVERY' });
    await ingestion.ingestBatch(unrelated, { ...context('REPLAY'), runType: 'DISCOVERY' });
    const unrelatedListing = (db.prepare(`SELECT o.listing_id AS id FROM canonical_listing_source_occurrences o
      JOIN source_items s ON s.id=o.source_item_id WHERE s.external_id='bound-unrelated' AND o.is_current=1`).get() as { id: number }).id;
    const beforeTitle = (db.prepare('SELECT title FROM canonical_listings WHERE id=?').get(unrelatedListing) as { title: string }).title;
    const beforeVersions = db.prepare("SELECT COUNT(*) AS n FROM source_item_versions WHERE source_item_id=(SELECT id FROM source_items WHERE external_id='bound-target')").get();
    const originalBound = CanonicalShadowService.prototype.reconcileBoundSourceItems;
    const boundSpy = jest.spyOn(CanonicalShadowService.prototype, 'reconcileBoundSourceItems').mockImplementation(function (this: CanonicalShadowService, sourceItemIds, observedAt) {
      const result = originalBound.call(this, sourceItemIds, observedAt);
      db.prepare("UPDATE canonical_listings SET title='unrelated guard mutation' WHERE id=?").run(unrelatedListing);
      return result;
    });

    let caught: unknown;
    try {
      await ingestion.ingestBatch(new FixtureAdapter({ id: 'bound-target', text: 'Apartment for rent $650 in Wat Bo, property code BOUND-1' }), {
        ...context('REPLAY'), runType: 'DISCOVERY', atomicDbStage: true,
      });
    } catch (error) { caught = error; }

    expect(caught).toMatchObject({ name: 'ScopedMutationViolationError' });
    expect((caught as { report?: { unexpectedWrites?: Array<{ table: string; key: string }> } }).report?.unexpectedWrites)
      .toEqual(expect.arrayContaining([expect.objectContaining({ table: 'canonical_listings', key: String(unrelatedListing) })]));
    expect(db.prepare('SELECT title FROM canonical_listings WHERE id=?').get(unrelatedListing)).toEqual({ title: beforeTitle });
    expect(db.prepare("SELECT COUNT(*) AS n FROM source_item_versions WHERE source_item_id=(SELECT id FROM source_items WHERE external_id='bound-target')").get())
      .toEqual(beforeVersions);
    boundSpy.mockRestore();
  });

  it.each(['occurrence', 'alias', 'moderation', 'media association', 'canonical listing', 'canonical property'] as const)(
    'rejects an unrelated pre-existing %s row reassigned into the batch scope', async (kind) => {
      await ingestion.ingestBatch(new FixtureAdapter({ id: `scope-unrelated-${kind}`,
        text: `House for rent $1200 in Sla Kram, property code UNRELATED-${kind}` }), {
        ...context('REPLAY'), runType: 'DISCOVERY',
      });
      const unrelated = db.prepare(`SELECT s.id AS source_item_id,o.id AS occurrence_id,o.listing_id,l.property_id,p.canonical_key AS property_key
        FROM source_items s JOIN canonical_listing_source_occurrences o ON o.source_item_id=s.id AND o.is_current=1
        JOIN canonical_listings l ON l.id=o.listing_id JOIN canonical_properties p ON p.id=l.property_id
        WHERE s.external_id=?`).get(`scope-unrelated-${kind}`) as {
          source_item_id:number;occurrence_id:number;listing_id:number;property_id:number;property_key:string;
        };
      const unrelatedAlias = `scope-unrelated-alias-${kind}`;
      db.prepare(`INSERT INTO canonical_listing_aliases(namespace,alias,listing_id) VALUES('public_listing_ref',?,?)`)
        .run(unrelatedAlias, unrelated.listing_id);
      const mediaId = Number(db.prepare(`INSERT INTO media_assets(source_item_id,source_url,normalized_url,first_seen_at,last_seen_at)
        VALUES(?,?,?,?,?)`).run(unrelated.source_item_id, `https://media.example/${kind}.jpg`, `https://media.example/${kind}.jpg`,
          '2026-10-01T00:00:00Z','2026-10-01T00:00:00Z').lastInsertRowid);
      const mediaAssociationId = Number(db.prepare(`INSERT INTO media_asset_source_occurrences(media_asset_id,source_item_id,listing_id,property_id)
        VALUES(?,?,?,?)`).run(mediaId, unrelated.source_item_id, unrelated.listing_id, unrelated.property_id).lastInsertRowid);
      const prototype = CanonicalShadowService.prototype as unknown as { persist: (...args: any[]) => unknown };
      const originalPersist = prototype.persist;
      const relinkSpy = jest.spyOn(prototype, 'persist').mockImplementation(function (this: CanonicalShadowService, ...args: any[]) {
        const persisted = originalPersist.apply(this, args);
        const targetSource = db.prepare("SELECT id FROM source_items WHERE external_id='scope-target'").get() as { id: number };
        const target = db.prepare(`SELECT o.listing_id,l.property_id FROM canonical_listing_source_occurrences o
          JOIN canonical_listings l ON l.id=o.listing_id WHERE o.source_item_id=? AND o.is_current=1`).get(targetSource.id) as {
            listing_id:number;property_id:number;
          };
        const targetProperty = db.prepare('SELECT canonical_key FROM canonical_properties WHERE id=?').get(target.property_id) as { canonical_key:string };
        if (kind === 'occurrence') db.prepare('UPDATE canonical_listing_source_occurrences SET listing_id=? WHERE id=?')
          .run(target.listing_id, unrelated.occurrence_id);
        if (kind === 'alias') db.prepare("UPDATE canonical_listing_aliases SET listing_id=? WHERE namespace='public_listing_ref' AND alias=?")
          .run(target.listing_id, unrelatedAlias);
        if (kind === 'moderation') {
          db.prepare('DELETE FROM canonical_listing_moderation WHERE listing_id=?').run(target.listing_id);
          db.prepare('UPDATE canonical_listing_moderation SET listing_id=? WHERE listing_id=?')
            .run(target.listing_id, unrelated.listing_id);
        }
        if (kind === 'media association') db.prepare('UPDATE media_asset_source_occurrences SET listing_id=?,property_id=?,source_item_id=? WHERE id=?')
          .run(target.listing_id, target.property_id, targetSource.id, mediaAssociationId);
        if (kind === 'canonical listing') db.prepare('UPDATE canonical_listings SET property_id=? WHERE id=?')
          .run(target.property_id, unrelated.listing_id);
        if (kind === 'canonical property') {
          db.prepare('UPDATE canonical_properties SET canonical_key=? WHERE id=?').run(`${targetProperty.canonical_key}-temporary`, target.property_id);
          db.prepare('UPDATE canonical_properties SET canonical_key=? WHERE id=?').run(targetProperty.canonical_key, unrelated.property_id);
        }
        return persisted;
      });
      let caught: unknown;
      try {
        await ingestion.ingestBatch(new FixtureAdapter({ id: 'scope-target',
          text: 'Apartment for rent $350 in Wat Bo, property code SCOPE-TARGET' }), {
          ...context('REPLAY'), runType: 'DISCOVERY', atomicDbStage: true,
        });
      } catch (error) { caught = error; }
      expect(caught).toMatchObject({ name: 'ScopedMutationViolationError' });
      expect(db.prepare("SELECT COUNT(*) AS n FROM source_items WHERE external_id='scope-target'").get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT listing_id FROM canonical_listing_source_occurrences WHERE id=?').get(unrelated.occurrence_id))
        .toEqual({ listing_id: unrelated.listing_id });
      expect(db.prepare("SELECT listing_id FROM canonical_listing_aliases WHERE namespace='public_listing_ref' AND alias=?").get(unrelatedAlias))
        .toEqual({ listing_id: unrelated.listing_id });
      expect(db.prepare('SELECT COUNT(*) AS n FROM canonical_listing_moderation WHERE listing_id=?').get(unrelated.listing_id))
        .toEqual({ n: 1 });
      expect(db.prepare('SELECT listing_id,property_id,source_item_id FROM media_asset_source_occurrences WHERE id=?').get(mediaAssociationId))
        .toEqual({ listing_id: unrelated.listing_id, property_id: unrelated.property_id, source_item_id: unrelated.source_item_id });
      expect(db.prepare('SELECT property_id FROM canonical_listings WHERE id=?').get(unrelated.listing_id))
        .toEqual({ property_id: unrelated.property_id });
      expect(db.prepare('SELECT canonical_key FROM canonical_properties WHERE id=?').get(unrelated.property_id))
        .toEqual({ canonical_key: unrelated.property_key });
      relinkSpy.mockRestore();
    });

  it('resolves one Facebook group to the same source across Bright Data and Camoufox methods', async () => {
    await ingestion.ingestBatch(new FixtureAdapter({ id: 'a', text: 'House for rent' }), context('BRIGHTDATA'));
    await ingestion.ingestBatch(new FixtureAdapter({ id: 'b', text: 'Apartment for rent' }), context('CAMOUFOX'));
    expect(db.prepare('SELECT COUNT(*) count FROM source_registry').get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT COUNT(*) count FROM processing_run_sources').get()).toEqual({ count: 2 });
  });

  it('identifies Camoufox and BrightData sightings as the same post, including rotating signed media URLs', async () => {
    const target = { name: 'Siem Reap Rentals', url: 'https://www.facebook.com/groups/654321/' };
    const postUrl = 'https://www.facebook.com/groups/654321/posts/123456/';
    const camoufoxUrl = 'https://www.facebook.com/share/p/opaque-share-token/';
    const rawText = '  Apartment for rent $400 monthly\nContact owner\n';
    const photoA = 'https://scontent-a.fbcdn.net/v/t39.30808-6/photo.jpg?sig=one';
    const photoB = 'https://scontent-b.fbcdn.net/v/t39.30808-6/photo.jpg?sig=two';
    const live = new FacebookLiveAdapter(async function* () {
      yield facebookGroupEnvelope({ source_url: camoufoxUrl, facebook_post_id: '123456', title: 'Translated apartment',
        raw_text: rawText, city: 'siem_reap', is_real_estate: true, photos: [photoA] }, target);
    });
    const post: ClassifiedReplayPost = { id: '123456', groupUrl: target.url, groupName: target.name,
      postUrl, content: rawText, classification: 'HOUSING_SUPPLY', photos: [photoB] };
    class FixtureReplay extends ReplayAdapter {
      async *fetchNewItems(_ctx: SourceRunContext): AsyncIterable<ClassifiedReplayPost> { yield post; }
    }
    const replay = new FixtureReplay('fixture-not-read');
    const firstNormalized = live.normalize(facebookGroupEnvelope({ source_url: camoufoxUrl, facebook_post_id: '123456',
      raw_text: rawText, city: 'siem_reap', photos: [photoA] }, target));
    const secondNormalized = replay.normalize(post);
    expect(firstNormalized.sourceIdentity.externalSourceId).toBe(secondNormalized.sourceIdentity.externalSourceId);
    expect(firstNormalized.externalId).toBe(secondNormalized.externalId);
    expect(firstNormalized.rawText).toBe(rawText);
    expect(firstNormalized.contentHash).toBe(secondNormalized.contentHash);
    expect(firstNormalized.mediaHash).toBe(secondNormalized.mediaHash);

    const first = await ingestion.ingestBatch(live, {
      ...context('CAMOUFOX'), runType: 'DISCOVERY', observedAt: '2026-10-07T00:00:00Z',
    });
    const second = await ingestion.ingestBatch(replay, {
      ...context('BRIGHTDATA'), runType: 'DISCOVERY', observedAt: '2026-10-08T00:00:00Z',
    });
    expect(first.newSourceItems).toBe(1);
    expect(second).toMatchObject({ newSourceItems: 0, unchangedSourceItems: 1 });
    expect(db.prepare('SELECT COUNT(*) n FROM source_registry').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) n FROM source_items').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT raw_text FROM source_item_versions ORDER BY id').all()).toEqual([{ raw_text: rawText }]);
    expect(db.prepare('SELECT last_seen_at FROM source_items').get()).toEqual({ last_seen_at: '2026-10-08T00:00:00Z' });

    post.content = `${rawText}Price updated`;
    const updated = await ingestion.ingestBatch(replay, {
      ...context('BRIGHTDATA'), runType: 'DISCOVERY', observedAt: '2026-10-09T00:00:00Z',
    });
    expect(updated).toMatchObject({ newSourceItems: 0, updatedSourceItems: 1 });
    expect(db.prepare('SELECT raw_text FROM source_item_versions ORDER BY id').all()).toEqual([
      { raw_text: rawText }, { raw_text: `${rawText}Price updated` },
    ]);
  });

  it('dry-run validates and counts without changing the database', async () => {
    const before = db.prepare('SELECT COUNT(*) count FROM source_registry').get();
    const result = await ingestion.ingestBatch(new FixtureAdapter({ id: 'x', text: 'Phone: 012 345 678' }), {
      ...context('REPLAY'), dryRun: true,
    });
    expect(result.dryRun).toBe(true);
    expect(result.newSourceItems).toBe(1);
    expect(db.prepare('SELECT COUNT(*) count FROM source_registry').get()).toEqual(before);
    expect(db.prepare('SELECT COUNT(*) count FROM processing_runs').get()).toEqual({ count: 0 });
  });

  it('skips live AI processing on unchanged discovery while refreshing last_seen', async () => {
    let processCalls = 0;
    const fetcher = async function* () {
      yield { sourceId: 'group-1', sourceName: 'Group 1', groupId: 'group-1', groupName: 'Group 1',
        listing: { title: '2BR apartment Wat Bo', description: 'For rent $400 monthly', raw_text: 'For rent $400 monthly', is_real_estate: true,
          source_url: 'https://facebook.com/groups/group-1/posts/123', city: 'siem_reap', photos: ['https://img.example/a.jpg'] } };
    };
    const adapter = new FacebookLiveAdapter(fetcher, async (_raw, item) => {
      processCalls++;
      return { ...item, aiResults: [{ stage: 'SUPPLY_EXTRACTION', provider: 'fixture', model: 'fixture-v1',
        fallbackDepth: 0, promptVersion: 'listing-v1', success: true, latencyMs: 5 }] };
    });
    const first = await ingestion.ingestBatch(adapter, { runType: 'DISCOVERY', ingestionMethod: 'BRIGHTDATA', observedAt: '2026-10-07T00:00:00Z' });
    const second = await ingestion.ingestBatch(adapter, { runType: 'DISCOVERY', ingestionMethod: 'BRIGHTDATA', observedAt: '2026-10-08T00:00:00Z' });
    expect(processCalls).toBe(1);
    expect(first.newSourceItems).toBe(1);
    expect(second.unchangedSourceItems).toBe(1);
    expect(second.providerCounts).toEqual({});
    expect(db.prepare('SELECT COUNT(*) count FROM ai_processing_results').get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT COUNT(*) count FROM source_item_versions').get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT last_seen_at FROM source_items').get()).toEqual({ last_seen_at: '2026-10-08T00:00:00Z' });
    expect(db.prepare('SELECT COUNT(*) count FROM external_provider_usage').get()).toEqual({ count: 2 });
  });

  it('uses natural rediscovery as last_seen evidence without changing availability confirmation', async () => {
    const adapters = [new FixtureAdapter({ id: 'natural-63', text: 'Apartment for rent $400 in Wat Bo, code NATURAL-63' }),
      new FixtureAdapter({ id: 'natural-140', text: 'House for rent $900 in Sla Kram, code NATURAL-140' })];
    for (const adapter of adapters) await ingestion.ingestBatch(adapter, {
      runType: 'DISCOVERY', ingestionMethod: 'BRIGHTDATA', observedAt: '2026-10-01T00:00:00Z',
    });
    const rows = db.prepare(`SELECT s.id AS source_item_id,o.id AS occurrence_id,o.listing_id FROM source_items s
      JOIN canonical_listing_source_occurrences o ON o.source_item_id=s.id AND o.is_current=1 ORDER BY s.external_id`).all() as
      Array<{ source_item_id: number; occurrence_id: number; listing_id: number }>;
    expect(rows).toHaveLength(2);
    for (const [index, row] of rows.entries()) {
      const occurrenceId = index === 0 ? 63 : 140;
      db.prepare('UPDATE canonical_listing_source_occurrences SET id=? WHERE id=?').run(occurrenceId, row.occurrence_id);
      db.prepare(`UPDATE canonical_listing_source_occurrences SET consecutive_terminal_checks=1,
        terminal_check_last_seen_at='2026-10-06T00:00:00Z',terminal_check_confirm_after_at='2026-10-07T06:00:00Z',
        next_check_at='2026-10-07T06:00:00Z' WHERE id=?`).run(occurrenceId);
      db.prepare("UPDATE canonical_listings SET availability_status='available',availability_last_confirmed_at='2026-09-30T00:00:00Z' WHERE id=?").run(row.listing_id);
    }
    for (const adapter of adapters) await ingestion.ingestBatch(adapter, {
      runType: 'DISCOVERY', ingestionMethod: 'BRIGHTDATA', observedAt: '2026-10-07T00:00:00Z',
    });
    for (const row of rows) {
      expect(db.prepare('SELECT last_seen_at,availability_last_confirmed_at FROM canonical_listings WHERE id=?').get(row.listing_id))
        .toEqual({ last_seen_at: '2026-10-07T00:00:00Z', availability_last_confirmed_at: '2026-09-30T00:00:00Z' });
      expect(db.prepare(`SELECT consecutive_terminal_checks,terminal_check_last_seen_at,terminal_check_confirm_after_at,next_check_at
        FROM canonical_listing_source_occurrences WHERE id=?`).get(row.occurrence_id === rows[0]!.occurrence_id ? 63 : 140)).toEqual({
        consecutive_terminal_checks: 0, terminal_check_last_seen_at: null,
        terminal_check_confirm_after_at: null, next_check_at: null,
      });
    }
  });

  it('updates media-only state and history without repeating AI extraction', async () => {
    let processCalls = 0;
    const fetcher = async function* (photo: string) {
      yield { sourceId: 'group-media', sourceName: 'Media Group', groupId: 'group-media',
        listing: { title: '2BR apartment Wat Bo', description: 'For rent $400 monthly', raw_text: 'For rent $400 monthly', is_real_estate: true,
          source_url: 'https://facebook.com/groups/group-media/posts/777', city: 'siem_reap', photos: [photo] } };
    };
    const adapter = (photo: string) => new FacebookLiveAdapter((ctx) => fetcher(photo), async (_raw, item) => {
      processCalls++;
      return { ...item, raw: { ...(item.raw as object), preservedExtraction: { bedrooms: 2 } } as unknown as typeof item.raw,
        aiResults: [{ stage: 'SUPPLY_EXTRACTION', provider: 'fixture', model: 'fixture-v1', success: true }] };
    });
    await ingestion.ingestBatch(adapter('https://img.example/old.jpg'), { ...context('BRIGHTDATA'), runType: 'DISCOVERY' });
    const changed = await ingestion.ingestBatch(adapter('https://img.example/new.jpg'), {
      ...context('BRIGHTDATA'), runType: 'DISCOVERY', observedAt: '2026-10-08T00:00:00Z',
    });
    expect(processCalls).toBe(1);
    expect(changed.updatedSourceItems).toBe(1);
    expect(db.prepare('SELECT media_hash FROM source_items').get()).not.toEqual({ media_hash: null });
    expect(db.prepare("SELECT COUNT(*) count FROM source_item_versions").get()).toEqual({ count: 2 });
    const payload = JSON.parse((db.prepare('SELECT raw_payload_json FROM source_items').get() as { raw_payload_json: string }).raw_payload_json);
    expect(payload.photos).toEqual(['https://img.example/new.jpg']);
    expect(payload.preservedExtraction).toEqual({ bedrooms: 2 });
    expect(changed.incrementalCanonicalItems).toBe(1);
    expect(db.prepare(`SELECT ma.normalized_url FROM media_asset_source_occurrences mo JOIN media_assets ma ON ma.id=mo.media_asset_id
      WHERE mo.source_item_id=(SELECT id FROM source_items WHERE external_id='777')`).all()).toEqual([{normalized_url:'https://img.example/new.jpg'}]);
    expect(db.prepare('SELECT COUNT(*) n FROM canonical_properties').get()).toEqual({n:1});
    expect(db.prepare('SELECT COUNT(*) n FROM canonical_listings').get()).toEqual({n:1});
  });

  it('queues repeat Bright Data observations and retries when signed photo URLs change', async () => {
    const root = mkdtempSync(path.join(tmpdir(),'homeasy-media-ingestion-'));
    const state = new DatabaseSync(':memory:');
    const firstUrl = 'https://scontent.fbcdn.net/a.jpg?sig=old';
    const secondUrl = 'https://scontent.fbcdn.net/a.jpg?sig=new';
    const post: ClassifiedReplayPost = {id:'70001',groupId:'123',groupUrl:'https://facebook.com/groups/123',groupName:'Siem Reap',postUrl:'https://facebook.com/groups/123/posts/70001',content:'Apartment for rent in Siem Reap $400 per month',classification:'HOUSING_SUPPLY',photos:[firstUrl],listingExtraction:{title_en:'Apartment in Siem Reap',price:400,currency:'USD',offer_type:'rent',sangkat:'Wat Bo'}};
    class FixtureReplay extends ReplayAdapter { async *fetchNewItems(): AsyncIterable<ClassifiedReplayPost> { yield post; } }
    const at = Date.now();
    try {
      await ingestion.ingestBatch(new FixtureReplay('unused'),{...context('BRIGHTDATA'),observedAt:new Date(at-1000).toISOString()});
      post.hostedMediaCandidates = [{sourceUrl:firstUrl,anchorId:'12'}];
      await ingestion.ingestBatch(new FixtureReplay('unused'),{...context('BRIGHTDATA'),observedAt:new Date(at).toISOString()});
      const saved = db.prepare('SELECT raw_payload_json FROM source_items WHERE external_id=?').get('70001') as {raw_payload_json:string};
      expect(JSON.parse(saved.raw_payload_json).hostedMediaCandidates).toEqual(post.hostedMediaCandidates);
      for (let i=0;i<5;i++) await runBrightDataMediaCycle(db,state,root,at+i*3600000,async()=>{throw new Error('expired');});
      expect(state.prepare('SELECT status FROM media_attempts').get()).toMatchObject({status:'exhausted'});
      post.photos = [secondUrl];
      post.hostedMediaCandidates = [{sourceUrl:secondUrl,anchorId:'12'}];
      await ingestion.ingestBatch(new FixtureReplay('unused'),{...context('BRIGHTDATA'),observedAt:new Date(at+1000).toISOString()});
      const jpeg = await sharp({create:{width:4,height:4,channels:3,background:'#123456'}}).jpeg().toBuffer();
      await runBrightDataMediaCycle(db,state,root,at+6*3600000,async()=>jpeg);
      expect(db.prepare('SELECT count(*) AS n FROM hosted_media_galleries WHERE is_active=1').get()).toMatchObject({n:1});
      const link = db.prepare('SELECT listing_id FROM canonical_listing_source_occurrences WHERE is_current=1').get() as {listing_id:number};
      expect(createContainer({db}).canonicalListingRepo.getPropertyById(link.listing_id,true)?.photos[0]).toContain('/api/v1/media/');
    } finally { state.close(); rmSync(root,{recursive:true,force:true}); }
  });

  it('renews a signed Facebook photo URL while retaining missing gallery photos and extraction', async () => {
    const original = 'https://scontent-a.fbcdn.net/v/t39.30808-6/a.jpg?oe=old';
    const renewed = 'https://scontent-b.fbcdn.net/v/t39.30808-6/a.jpg?oe=new';
    const second = 'https://scontent-a.fbcdn.net/v/t39.30808-6/b.jpg?oe=old';
    const other = 'https://images.example.com/property.jpg';
    let aiCalls = 0;
    const adapter = (photos: string[], postedAt = '2026-09-20T00:00:00Z') => new FacebookLiveAdapter(async function* () {
      yield { sourceId: 'fb-media-renewal', sourceName: 'Facebook Media', groupId: 'fb-media-renewal',
        listing: { title: '2BR apartment in Wat Bo', description: 'For rent $400 monthly',
          raw_text: `For rent $400 monthly, 2BR apartment in Wat Bo. Original source mention ${original}`,
          is_real_estate: true,
          source_url: 'https://facebook.com/groups/fb-media-renewal/posts/1001',
          posted_at: postedAt, city: 'siem_reap', photos } };
    }, async (_raw, item) => {
      aiCalls++;
      return { ...item, raw: { ...item.raw, preservedExtraction: { bedrooms: 2 } } };
    });
    const first = await ingestion.ingestBatch(adapter([original, second, other]), {
      ...context('CAMOUFOX'), runType: 'DISCOVERY', observedAt: '2026-10-07T00:00:00Z',
    });
    expect(first.newSourceItems).toBe(1);
    const initial = db.prepare('SELECT id,content_hash,media_hash,published_at FROM source_items').get() as {
      id: number; content_hash: string; media_hash: string; published_at: string;
    };
    const listing = db.prepare('SELECT id FROM canonical_listings').get() as { id: number };
    const initialOccurrence = db.prepare('SELECT posted_at,content_changed_at FROM canonical_listing_source_occurrences').get();
    const saved = JSON.parse((db.prepare('SELECT raw_payload_json FROM source_items').get() as { raw_payload_json: string }).raw_payload_json);
    saved.providerMetadata = { attributionUrl: original };
    db.prepare('UPDATE source_items SET raw_payload_json=? WHERE id=?').run(JSON.stringify(saved), initial.id);

    // A follow-up provider may return just one of several known photos.
    const changed = await ingestion.ingestBatch(adapter([renewed], '2026-10-08T00:00:00Z'), {
      ...context('BRIGHTDATA'), runType: 'DISCOVERY', observedAt: '2026-10-08T00:00:00Z',
    });
    expect(changed).toMatchObject({ unchangedSourceItems: 1, updatedSourceItems: 0, newVersions: 0 });
    expect(aiCalls).toBe(1);
    expect(db.prepare('SELECT id,content_hash,media_hash,published_at FROM source_items').get()).toEqual(initial);
    expect(db.prepare('SELECT posted_at,content_changed_at FROM canonical_listing_source_occurrences').get())
      .toEqual(initialOccurrence);
    expect(db.prepare('SELECT COUNT(*) n FROM source_item_versions').get()).toEqual({ n: 1 });
    const payload = JSON.parse((db.prepare('SELECT raw_payload_json FROM source_items').get() as { raw_payload_json: string }).raw_payload_json);
    expect(payload.preservedExtraction).toEqual({ bedrooms: 2 });
    expect(payload.photos).toEqual(expect.arrayContaining([renewed, second, other]));
    expect(payload.photos).toHaveLength(3);
    expect(payload.listing.photos).toEqual(expect.arrayContaining([renewed, second, other]));
    expect(payload.listing.raw_text).toContain(original);
    expect(payload.listing.raw_text).not.toContain(renewed);
    expect(payload.providerMetadata.attributionUrl).toBe(original);
    const media = db.prepare(`SELECT ma.source_url FROM media_asset_source_occurrences mo
      JOIN media_assets ma ON ma.id=mo.media_asset_id WHERE mo.source_item_id=? ORDER BY ma.source_url`)
      .all(initial.id) as Array<{ source_url: string }>;
    expect(media.map((entry) => entry.source_url).sort()).toEqual([renewed, second, other].sort());
    const property = createContainer({ db }).canonicalListingRepo.getPropertyById(listing.id, true);
    expect(property?.photos).toEqual(expect.arrayContaining([renewed, second, other]));
    expect(property?.photos).not.toContain(original);

    const duplicate = await ingestion.ingestBatch(adapter([renewed]), {
      ...context('CAMOUFOX'), runType: 'DISCOVERY', observedAt: '2026-10-09T00:00:00Z',
    });
    expect(duplicate).toMatchObject({ newVersions: 0, incrementalCanonicalItems: 0 });
    expect(db.prepare('SELECT COUNT(*) n FROM source_item_versions').get()).toEqual({ n: 1 });

    const stale = await ingestion.ingestBatch(adapter([original]), {
      ...context('BRIGHTDATA'), runType: 'DISCOVERY', observedAt: '2026-10-07T12:00:00Z',
    });
    expect(stale.newVersions).toBe(0);
    const afterStale = JSON.parse((db.prepare('SELECT raw_payload_json FROM source_items').get() as { raw_payload_json: string }).raw_payload_json);
    expect(afterStale.photos).toContain(renewed);
    expect(afterStale.photos).not.toContain(original);
    expect(aiCalls).toBe(1);
  });

  it('renews the URL inside legacy photoAssets without dropping its perceptual hash', async () => {
    const oldPhoto = 'https://scontent-a.fbcdn.net/v/t39.30808-6/legacy.jpg?oe=expired';
    const newPhoto = 'https://scontent-b.fbcdn.net/v/t39.30808-6/legacy.jpg?oe=renewed';
    const otherPhoto = 'https://example.com/gallery/second.jpg';
    const perceptualHash = '01'.repeat(32);
    const content = 'For rent $450 monthly in Wat Bo, 2 bedrooms';
    const source: ClassifiedReplayPost = {
      id: '1002', groupUrl: 'https://facebook.com/groups/legacy-media-group',
      groupName: 'Legacy Media Group', postUrl: 'https://facebook.com/groups/legacy-media-group/posts/1002',
      content, classification: 'HOUSING_SUPPLY', photos: [oldPhoto, otherPhoto],
      photoAssets: [{ url: oldPhoto, perceptualHash }, { url: otherPhoto }],
      listingExtraction: { title_en: '2BR apartment Wat Bo', price: 450, currency: 'USD', offer_type: 'rent', sangkat: 'Wat Bo' },
    };
    class FixtureReplay extends ReplayAdapter {
      async *fetchNewItems(): AsyncIterable<ClassifiedReplayPost> { yield source; }
    }
    await ingestion.ingestBatch(new FixtureReplay('not-read'), context('REPLAY'));
    const renewed = await ingestion.ingestBatch(new FacebookLiveAdapter(async function* () {
      yield { sourceId: 'legacy-media-group', sourceName: 'Legacy Media Group',
        listing: { title: '2BR apartment Wat Bo', raw_text: content, is_real_estate: true,
          source_url: source.postUrl!, city: 'siem_reap', photos: [newPhoto] } };
    }), { ...context('CAMOUFOX'), runType: 'DISCOVERY', observedAt: '2026-10-08T00:00:00Z' });
    expect(renewed).toMatchObject({ unchangedSourceItems: 1, newVersions: 0 });
    const payload = JSON.parse((db.prepare('SELECT raw_payload_json FROM source_items').get() as { raw_payload_json: string }).raw_payload_json);
    expect(payload.photoAssets).toEqual([{ url: newPhoto, perceptualHash }, { url: otherPhoto }]);
    expect(payload.photos).toEqual(expect.arrayContaining([newPhoto, otherPhoto]));
    expect(db.prepare('SELECT COUNT(*) n FROM source_item_versions').get()).toEqual({ n: 1 });
    expect(db.prepare(`SELECT ma.source_url,ma.perceptual_hash FROM media_asset_source_occurrences mo
      JOIN media_assets ma ON ma.id=mo.media_asset_id WHERE ma.source_url=?`).get(newPhoto))
      .toEqual({ source_url: newPhoto, perceptual_hash: perceptualHash });
  });

  it('marks explicit rented edits as availability evidence and keeps source history', async () => {
    const first = new FixtureAdapter({ id: 'availability-1', text: 'For rent $400 Wat Bo' });
    await ingestion.ingestBatch(first, { ...context('REPLAY'), runType: 'DISCOVERY' });
    const source = db.prepare('SELECT id,source_registry_id FROM source_items').get() as { id: number; source_registry_id: number };
    const listingId=(db.prepare('SELECT listing_id FROM canonical_listing_source_occurrences WHERE source_item_id=? AND is_current=1').get(source.id) as {listing_id:number}).listing_id;
    db.prepare("UPDATE canonical_listings SET availability_status='available' WHERE id=?").run(listingId);
    await ingestion.ingestBatch(new FixtureAdapter({ id: 'availability-1', text: 'RENTED — this unit is no longer available' }), {
      ...context('REPLAY'), runType: 'DISCOVERY', observedAt: '2026-10-08T00:00:00Z',
    });
    expect(db.prepare('SELECT availability_status,availability_last_confirmed_at FROM canonical_listings WHERE id=?').get(listingId))
      .toEqual({ availability_status: 'rented', availability_last_confirmed_at: '2026-10-08T00:00:00Z' });
    expect(db.prepare('SELECT availability_signal FROM canonical_listing_source_occurrences WHERE source_item_id=?').get(source.id))
      .toEqual({ availability_signal: 'unavailable' });
    expect(db.prepare('SELECT check_type,result FROM availability_checks WHERE listing_id=?').get(listingId))
      .toEqual({ check_type: 'CONTENT_CHANGE', result: 'UNAVAILABLE' });
    expect(db.prepare('SELECT COUNT(*) count FROM source_item_versions WHERE source_item_id=?').get(source.id)).toEqual({ count: 2 });
    expect(db.prepare('SELECT COUNT(*) count FROM canonical_properties').get()).toEqual({ count: 1 });
    await ingestion.ingestBatch(new FixtureAdapter({ id: 'availability-1', text: 'AVAILABLE now — same Wat Bo unit' }), {
      ...context('REPLAY'), runType: 'DISCOVERY', observedAt: '2026-10-20T00:00:00Z',
    });
    expect(db.prepare('SELECT availability_status,availability_last_confirmed_at FROM canonical_listings WHERE id=?').get(listingId))
      .toEqual({ availability_status: 'available', availability_last_confirmed_at: '2026-10-20T00:00:00Z' });
    expect(db.prepare('SELECT availability_signal FROM canonical_listing_source_occurrences WHERE source_item_id=? AND is_current=1').get(source.id))
      .toEqual({ availability_signal: 'available' });
    expect(db.prepare('SELECT result,new_status FROM availability_checks WHERE listing_id=? ORDER BY id').all(listingId))
      .toEqual([{ result: 'UNAVAILABLE', new_status: 'rented' }, { result: 'ALIVE', new_status: 'available' }]);
    expect(db.prepare('SELECT COUNT(*) count FROM canonical_properties').get()).toEqual({ count: 1 });
  });

  it('ingests a new repost into the existing repost cluster and canonical Listing', async () => {
    const fetcher = async function* (externalId: string) {
      yield { sourceId:'fb-repost-group',sourceName:'FB Reposts',groupId:'fb-repost-group',groupName:'FB Reposts',
        listing:{title:'2BR apartment Wat Bo',description:'For rent $400 monthly, property code WAT-42, phone 012 345 678',is_real_estate:true,
          raw_text:'2BR apartment Wat Bo for rent $400 monthly property code WAT-42 phone 012 345 678',
          source_url:`https://facebook.com/groups/fb-repost-group/posts/${externalId}`,city:'siem_reap',photos:['https://img.example/repost.jpg'],
          price:400,currency:'USD',category:'apartment',property_type:'Apartment',bedrooms:2,location:'Wat Bo',
          listing_facts_json:JSON.stringify({title_en:'2BR apartment Wat Bo',description_en:'For rent $400 monthly',price:400,currency:'USD',
            category:'apartment',property_type:'Apartment',bedrooms:2,city:'siem_reap',sangkat:'Wat Bo',offer_type:'rent'})}};
    };
    const adapter = (id:string) => new FacebookLiveAdapter(() => fetcher(id));
    const first=await ingestion.ingestBatch(adapter('post-a'),{...context('BRIGHTDATA'),runType:'DISCOVERY'});
    const second=await ingestion.ingestBatch(adapter('post-b'),{...context('BRIGHTDATA'),runType:'DISCOVERY',observedAt:'2026-10-08T00:00:00Z'});
    expect(first.globalCanonicalRuns).toBe(0);
    expect(first.scopedCanonicalRuns).toBe(1);
    expect(second.incrementalRepostItems).toBe(1);
    expect(second.occurrencesAttached).toBe(1);
    expect(second.globalCanonicalRuns).toBe(0);
    expect(second.scopedCanonicalRuns).toBe(1);
    expect(db.prepare('SELECT COUNT(*) count FROM source_items').get()).toEqual({count:2});
    expect(db.prepare('SELECT COUNT(*) count FROM canonical_properties').get()).toEqual({count:1});
    expect(db.prepare('SELECT COUNT(*) count FROM canonical_listings').get()).toEqual({count:1});
    expect(db.prepare('SELECT COUNT(*) count FROM canonical_listing_source_occurrences WHERE is_current=1').get()).toEqual({count:2});
    const repeat=await ingestion.ingestBatch(adapter('post-b'),{...context('BRIGHTDATA'),runType:'DISCOVERY',observedAt:'2026-10-09T00:00:00Z'});
    expect(repeat.unchangedSourceItems).toBe(1);
    expect(repeat.incrementalRepostItems).toBe(0);
    expect(repeat.incrementalCanonicalItems).toBe(0);
    expect(repeat.globalCanonicalRuns).toBe(0);
    expect(repeat.scopedCanonicalRuns).toBe(0);
    expect(repeat.newVersions).toBe(0);
    expect(db.prepare('SELECT COUNT(*) count FROM canonical_listing_source_occurrences WHERE is_current=1').get()).toEqual({count:2});
  });

  it('keeps a changed price on its existing canonical binding through the complete ingestion path', async () => {
    let extractionCalls=0;
    const fetcher = async function* (price:number) {
      yield {sourceId:'fb-price-group',sourceName:'Price Group',groupId:'fb-price-group',groupName:'Price Group',
        listing:{title:'2BR apartment Wat Bo',description:`For rent $${price} monthly`,raw_text:`2BR apartment Wat Bo for rent $${price} monthly`,is_real_estate:true,
          source_url:'https://facebook.com/groups/fb-price-group/posts/price-123',city:'siem_reap',price,currency:'USD',category:'apartment',property_type:'Apartment',bedrooms:2,
          photos:[],location:'Wat Bo',listing_facts_json:JSON.stringify({title_en:'2BR apartment Wat Bo',description_en:`For rent $${price} monthly`,price,currency:'USD',
            category:'apartment',property_type:'Apartment',bedrooms:2,city:'siem_reap',sangkat:'Wat Bo',offer_type:'rent'})}};
    };
    const adapter=(price:number)=>new FacebookLiveAdapter(()=>fetcher(price),async(_raw,item)=>{
      extractionCalls++;
      return {...item,aiResults:[{stage:'SUPPLY_EXTRACTION',provider:'fixture',model:'fixture-v1',success:true}]};
    });
    await ingestion.ingestBatch(adapter(400),{...context('BRIGHTDATA'),runType:'DISCOVERY',observedAt:'2026-10-01T00:00:00Z'});
    const before=db.prepare(`SELECT o.id occurrence_id,o.listing_id,l.property_id,l.price FROM canonical_listing_source_occurrences o JOIN canonical_listings l ON l.id=o.listing_id
      WHERE o.is_current=1`).get() as {occurrence_id:number;listing_id:number;property_id:number;price:number};
    const changed=await ingestion.ingestBatch(adapter(350),{...context('BRIGHTDATA'),runType:'DISCOVERY',observedAt:'2026-10-02T00:00:00Z'});
    const after=db.prepare(`SELECT o.id occurrence_id,o.listing_id,l.property_id,l.price,o.price_seen,o.last_seen_at FROM canonical_listing_source_occurrences o JOIN canonical_listings l ON l.id=o.listing_id
      WHERE o.is_current=1`).get();
    expect(extractionCalls).toBe(2);
    expect(changed.updatedSourceItems).toBe(1);
    expect(changed.canonicalBindingsUpdated).toBe(1);
    expect(changed.globalCanonicalRuns).toBe(0);
    expect(after).toEqual({...before,price:35000,price_seen:35000,last_seen_at:'2026-10-02T00:00:00Z'});
    expect(db.prepare('SELECT COUNT(*) count FROM source_items').get()).toEqual({count:1});
    expect(db.prepare('SELECT COUNT(*) count FROM source_item_versions').get()).toEqual({count:2});
    const repeated=await ingestion.ingestBatch(adapter(350),{...context('BRIGHTDATA'),runType:'DISCOVERY',observedAt:'2026-10-03T00:00:00Z'});
    expect(repeated.unchangedSourceItems).toBe(1);
    expect(repeated.newVersions).toBe(0);
    expect(repeated.incrementalRepostItems).toBe(0);
    expect(repeated.incrementalCanonicalItems).toBe(0);
    expect(repeated.globalCanonicalRuns).toBe(0);
    expect(db.prepare('SELECT COUNT(*) count FROM canonical_listing_source_occurrences WHERE is_current=1').get()).toEqual({count:1});
  });

  it('recovers after an interruption immediately after SourceItem persistence', async () => {
    const fetcher=async function*(){yield {sourceId:'recovery-group',sourceName:'Recovery',groupId:'recovery-group',groupName:'Recovery',
      listing:{title:'2BR apartment Wat Bo',description:'For rent $400 monthly',raw_text:'2BR apartment Wat Bo for rent $400 monthly',is_real_estate:true,
        source_url:'https://facebook.com/groups/recovery-group/posts/1',city:'siem_reap',photos:[]}};};
    const adapter=new FacebookLiveAdapter(fetcher);
    const failOnce=jest.spyOn(RepostClusteringService.prototype,'runIncremental').mockImplementationOnce(()=>{throw new Error('simulated interruption');});
    const first=await ingestion.ingestBatch(adapter,{...context('BRIGHTDATA'),runType:'DISCOVERY'});
    expect(first.errors).toHaveLength(1);
    expect(db.prepare('SELECT COUNT(*) count FROM source_items').get()).toEqual({count:1});
    expect(db.prepare('SELECT COUNT(*) count FROM dedupe_cluster_members').get()).toEqual({count:0});
    const retried=await ingestion.ingestBatch(adapter,{...context('BRIGHTDATA'),runType:'DISCOVERY',observedAt:'2026-10-08T00:00:00Z'});
    expect(retried.unchangedSourceItems).toBe(1);
    expect(retried.incrementalRepostItems).toBe(1);
    expect(retried.globalCanonicalRuns).toBe(0);
    expect(retried.scopedCanonicalRuns).toBe(1);
    expect(db.prepare('SELECT COUNT(*) count FROM dedupe_cluster_members').get()).toEqual({count:1});
    expect(db.prepare('SELECT COUNT(*) count FROM canonical_listing_source_occurrences WHERE is_current=1').get()).toEqual({count:1});
    failOnce.mockRestore();
  });

  it('recovers after repost assignment when canonical occurrence materialization is interrupted', async () => {
    const fetcher=async function*(){yield {sourceId:'canonical-recovery',sourceName:'Canonical Recovery',groupId:'canonical-recovery',groupName:'Canonical Recovery',
      listing:{title:'2BR apartment Wat Bo',description:'For rent $400 monthly',raw_text:'2BR apartment Wat Bo for rent $400 monthly',is_real_estate:true,
        source_url:'https://facebook.com/groups/canonical-recovery/posts/1',city:'siem_reap',photos:[]}};};
    const adapter=new FacebookLiveAdapter(fetcher);
    const failOnce=jest.spyOn(CanonicalShadowService.prototype,'reconcileSourceItemsScoped').mockImplementationOnce(()=>{throw new Error('simulated occurrence interruption');});
    await expect(ingestion.ingestBatch(adapter,{...context('BRIGHTDATA'),runType:'DISCOVERY'})).rejects.toThrow('simulated occurrence interruption');
    expect(db.prepare('SELECT COUNT(*) count FROM dedupe_cluster_members').get()).toEqual({count:1});
    expect(db.prepare('SELECT COUNT(*) count FROM canonical_listing_source_occurrences WHERE is_current=1').get()).toEqual({count:0});
    const retry=await ingestion.ingestBatch(adapter,{...context('BRIGHTDATA'),runType:'DISCOVERY',observedAt:'2026-10-08T00:00:00Z'});
    expect(retry.unchangedSourceItems).toBe(1);
    expect(retry.incrementalRepostItems).toBe(0);
    expect(retry.globalCanonicalRuns).toBe(0);
    expect(retry.scopedCanonicalRuns).toBe(1);
    expect(db.prepare('SELECT COUNT(*) count FROM canonical_listing_source_occurrences WHERE is_current=1').get()).toEqual({count:1});
    failOnce.mockRestore();
  });
});
