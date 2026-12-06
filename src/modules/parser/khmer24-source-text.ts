import type { RawListing } from './schemas';

/** Legacy collectors could omit explicit source fields. Only unprocessed
 * inputs may use their display fields as a compatibility fallback. */
export function isUnenrichedKhmer24Listing(listing: RawListing): boolean {
  return listing.is_real_estate === undefined && !listing.listing_facts_json && !listing.review_status;
}

export function khmer24OriginalBody(listing: RawListing): string | undefined {
  if (listing.source_text_origin) return listing.raw_text;
  return listing.raw_text ?? (listing.source_title === undefined && isUnenrichedKhmer24Listing(listing)
    ? [listing.title, listing.description].filter(Boolean).join('\n') : undefined);
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** An origin label is valid only when the collector also retained its heading. */
export function validKhmer24Acquisition(listing: {
  source_text_origin?: unknown; source_title?: unknown; raw_text?: unknown;
}): boolean {
  return (listing.source_text_origin === 'khmer24_json_ld_product'
    || listing.source_text_origin === 'khmer24_dom_detail')
    && typeof listing.source_title === 'string' && Boolean(listing.source_title.trim())
    && (listing.raw_text === undefined || typeof listing.raw_text === 'string');
}

function sameSourcePrice(previous: Record<string, unknown>, incoming: Record<string, unknown>): boolean {
  return previous.source_price === incoming.source_price
    && previous.source_price_currency === incoming.source_price_currency
    && previous.source_price_origin === incoming.source_price_origin;
}

/** Only a retained, consistent live collector envelope can correct source
 * acquisition metadata on a same-content observation. */
export function khmer24AcquisitionChanged(previousPayload: unknown, previousBody: string | null,
  incomingPayload: unknown, incomingBody: string | null): boolean {
  const previous = record(previousPayload);
  const incoming = record(incomingPayload);
  const oldListing = record(previous?.listing);
  const newListing = record(incoming?.listing);
  if (!incoming || incoming.sourceType !== 'KHMER24' || !newListing || !validKhmer24Acquisition(newListing)
    || (newListing.raw_text ?? null) !== incomingBody || record(incoming.legacyProperty)) return false;
  return !previous || Boolean(record(previous.legacyProperty)) || !oldListing || !validKhmer24Acquisition(oldListing)
    || (oldListing.raw_text ?? null) !== previousBody || oldListing.source_title !== newListing.source_title
    || previousBody !== incomingBody || !sameSourcePrice(oldListing, newListing);
}

/** Compare the retained source input, excluding generated display/extraction
 * fields and non-extraction provenance such as the seller address or map pin. */
export function sameKhmer24AcquisitionInput(previousPayload: unknown, incomingPayload: unknown,
  body: string | null): boolean {
  const previous = record(previousPayload);
  const incoming = record(incomingPayload);
  const oldListing = record(previous?.listing);
  const newListing = record(incoming?.listing);
  return Boolean(previous?.sourceType === 'KHMER24' && incoming?.sourceType === 'KHMER24'
    && !record(previous.legacyProperty) && !record(incoming.legacyProperty) && oldListing && newListing
    && (oldListing.raw_text ?? null) === body && (newListing.raw_text ?? null) === body
    && oldListing.source_title === newListing.source_title
    && (oldListing.source_text_origin === newListing.source_text_origin
      || (validKhmer24Acquisition(oldListing) && validKhmer24Acquisition(newListing)))
    && sameSourcePrice(oldListing, newListing));
}

function matchesEnrichedDisplay(listing: Record<string, unknown>, body: string | null): boolean {
  if (!body?.trim()) return false;
  // Raw-first VPS ingestion also marks an unprocessed listing pending.
  // That retry marker alone is not evidence of generated display fields.
  const enriched = listing.is_real_estate !== undefined || Boolean(listing.listing_facts_json)
    || Boolean(listing.review_status && listing.review_reason !== 'LLM extraction unavailable');
  if (!enriched) return false;
  const normalize = (value: string): string => value.replace(/\s+/g, ' ').trim();
  const title = typeof listing.title === 'string' ? listing.title : '';
  const description = typeof listing.description === 'string' ? listing.description : '';
  const normalizedBody = normalize(body);
  return [description, `${title}\n${description}`].some(value => normalize(value) === normalizedBody);
}

/** The indexed body is also used for historical version identity. A live
 * envelope must retain the same body before downstream consumers can use it
 * as text evidence. Legacy inventory hashes cover a composite of fields. */
export function persistedSourceEvidence(sourceType: string | null, payload: Record<string, unknown>, indexedBody: string | null): {
  body: string | null; useIndexedHash: boolean; uncertain: boolean;
} {
  if (sourceType !== 'KHMER24') return { body: indexedBody, useIndexedHash: true, uncertain: false };
  const legacy = record(payload.legacyProperty);
  if (legacy) {
    const body = typeof legacy.raw_text === 'string' ? legacy.raw_text : null;
    return { body, useIndexedHash: false, uncertain: body === null };
  }
  if (payload.sourceType === 'KHMER24' || typeof payload.sourceId === 'string') {
    const listing = record(payload.listing);
    const body = typeof listing?.raw_text === 'string' ? listing.raw_text : null;
    if (!listing || body !== indexedBody
      || (listing.source_text_origin !== undefined ? !validKhmer24Acquisition(listing) : matchesEnrichedDisplay(listing, body))) {
      return { body: null, useIndexedHash: false, uncertain: true };
    }
    return { body, useIndexedHash: Boolean(body?.trim()), uncertain: false };
  }
  // Older import shapes without a live envelope retain their existing semantics.
  return { body: indexedBody, useIndexedHash: Boolean(indexedBody?.trim()), uncertain: false };
}

/** Recognized historical envelopes cannot prove a heading independently of
 * the collector's acquisition metadata. The legacy inventory has no such
 * metadata; its original body remains available through persistedSourceEvidence. */
export function persistedSourceHeading(sourceType: string | null, payload: Record<string, unknown>, indexedBody: string | null): string {
  const listing = record(payload.listing);
  const heading = typeof listing?.source_title === 'string' ? listing.source_title : '';
  if (sourceType !== 'KHMER24') return heading;
  if (record(payload.legacyProperty)) return '';
  if (payload.sourceType === 'KHMER24' || typeof payload.sourceId === 'string') {
    if (!listing || !validKhmer24Acquisition(listing)
      || persistedSourceEvidence(sourceType, payload, indexedBody).uncertain) return '';
  }
  return heading;
}
