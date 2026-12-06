import { env } from '../../config/env';
import type { AppContainer } from '../../container';
import type { RawListing } from './schemas';
import type { IngestionBatchResult, SourceRunContext } from './ingestion-contracts';
import { Khmer24LiveAdapter, type LiveListingEnvelope } from './live-source-adapters';
import { classifyKhmer24Listing, enrichListingsWithLLM } from './khmer24.scraper';
import { isUnenrichedKhmer24Listing, khmer24AcquisitionChanged, khmer24OriginalBody } from './khmer24-source-text';

/** Shared by local imports and the VPS endpoint; classification and canonical
 * reconciliation run where the destination SQLite actually lives. */
export async function ingestKhmer24Listings(
  container: AppContainer, listings: RawListing[], noEnrich = false, acquisition?: SourceRunContext['acquisition'],
  receipt?: SourceRunContext['atomicDbReceipt'],
): Promise<IngestionBatchResult> {
  const run: SourceRunContext = { runType: 'DISCOVERY', ingestionMethod: 'KHMER24_SCRAPER', parserVersion: 'khmer24-canonical-v1',
    ...(acquisition ? { acquisition, observedAt: acquisition.acquiredAt, atomicDbReceipt: receipt } : {}) };
  const envelopes: LiveListingEnvelope[] = listings.map((listing) => ({
    listing: {
      ...listing, raw_text: khmer24OriginalBody(listing),
      source_title: listing.source_title ?? (!listing.source_text_origin && isUnenrichedKhmer24Listing(listing) ? listing.title : undefined),
    },
    sourceName: 'Khmer24 Siem Reap', sourceId: 'siem-reap', sourceUrl: 'https://www.khmer24.com/en',
  }));
  if (env.HOMEASY_DEPLOYMENT_ROLE === 'vps' && !noEnrich) {
    const adapter = new Khmer24LiveAdapter(async function* () {
      for (const envelope of envelopes) yield { ...envelope, classification: 'UNCLASSIFIED', listing: {
        ...envelope.listing,
        review_status: 'pending', review_reason: 'LLM extraction unavailable',
      } };
    });
    // A scheduled HTTP batch is already acquired, bounded and raw-only. Commit
    // its observations and reconciliation together before acknowledging it.
    if (acquisition) return container.ingestionService.ingestBatch({
      sourceType: adapter.sourceType,
      fetchNewItems: context => adapter.fetchNewItems(context),
      normalize: raw => adapter.normalize(raw),
    }, { ...run, atomicDbStage: true });
    return container.ingestionService.ingestBatch(adapter, run);
  }
  const adapter = new Khmer24LiveAdapter(async function* () { yield* envelopes; });
  const states = envelopes.map((envelope) => {
    const normalized = adapter.normalize(envelope);
    const sourceId = container.sourceIngestionRepo.findSourceId(
      container.sourceIngestionRepo.makeSourceKey(normalized.sourceIdentity),
    );
    const existing = sourceId === undefined ? undefined :
      container.sourceIngestionRepo.findSourceItemState(sourceId, normalized.externalId);
    let priorPayload: unknown;
    if (existing) {
      try { priorPayload = JSON.parse(existing.rawPayloadJson); } catch { /* Fresh acquisition can repair an invalid envelope. */ }
    }
    const changed = !existing || existing.contentHash !== (normalized.contentHash ?? null)
      || khmer24AcquisitionChanged(priorPayload, existing.rawText, normalized.raw, normalized.rawText ?? null)
      || existing.classification === 'UNCLASSIFIED' || existing.classification === null;
    const classification = existing?.classification;
    const priorClass = ['HOUSING_SUPPLY', 'HOUSING_DEMAND', 'HOUSING_ADJACENT', 'IRRELEVANT', 'UNCLASSIFIED']
      .includes(classification ?? '') ? classification as LiveListingEnvelope['classification'] : undefined;
    const stale = Boolean(acquisition && existing && Date.parse(acquisition.acquiredAt) < Date.parse(existing.lastSeenAt));
    return { contentChanged: changed && !stale, classification: priorClass };
  });
  const contentChanged = envelopes.filter((_, index) => states[index].contentChanged);

  const changedListings = noEnrich || !contentChanged.length
    ? contentChanged.map((envelope) => envelope.listing)
    : await enrichListingsWithLLM(contentChanged.map((envelope) => envelope.listing), { inclusive: true });
  // Inclusive enrichment preserves input order. Missing/shortened results require
  // a retry for the entire changed cohort rather than shifting data between posts.
  let enrichmentIndex = 0;
  const enrichmentComplete = changedListings.length === contentChanged.length;
  const processed = envelopes.map((envelope, index) => {
    const state = states[index];
    const enriched = state.contentChanged && enrichmentComplete ? changedListings[enrichmentIndex] : undefined;
    if (state.contentChanged) enrichmentIndex++;
    // The extractor can return an UNCLASSIFIED fallback after a transient AI
    // failure. Keep the raw source in SQLite, but require Mac outbox replay.
    const processingError = !noEnrich && state.contentChanged &&
      (!enriched || (enriched.is_real_estate == null && enriched.review_reason === 'LLM extraction unavailable'))
      ? 'LLM extraction unavailable' : undefined;
    const classification = state.contentChanged
      ? classifyKhmer24Listing(noEnrich ? undefined : enriched)
      : state?.classification ?? 'UNCLASSIFIED';
    return { ...envelope, classification, processingError, listing: {
      ...(enriched ?? envelope.listing), raw_text: envelope.listing.raw_text, source_title: envelope.listing.source_title,
      source_text_origin: envelope.listing.source_text_origin,
    } };
  });
  const processedAdapter = new Khmer24LiveAdapter(async function* () { yield* processed; });
  if (acquisition && receipt) return container.ingestionService.ingestBatch({
    sourceType: processedAdapter.sourceType,
    fetchNewItems: context => processedAdapter.fetchNewItems(context),
    normalize: raw => processedAdapter.normalize(raw),
  }, { ...run, atomicDbStage: true });
  return container.ingestionService.ingestBatch(processedAdapter, run);
}
