import type { DatabaseSync } from 'node:sqlite';
import { khmer24AcquisitionChanged } from '../../modules/parser/khmer24-source-text';

export type SourceType = 'FACEBOOK_GROUP' | 'KHMER24' | 'AGENT' | 'LANDLORD' | 'REAL_ESTATE_PORTAL' | 'MANUAL';
export type IngestionMethod = 'BRIGHTDATA' | 'CAMOUFOX' | 'KHMER24_SCRAPER' | 'DIRECT_SUBMISSION' | 'MANUAL' | 'REPLAY';
export type SourceIdentifierType = 'PHONE' | 'TELEGRAM' | 'WHATSAPP' | 'EMAIL' | 'PROPERTY_CODE' | 'AGENCY_CODE' | 'MAPS_URL' | 'MAPS_PLACE_ID';

export interface SourceIdentityInput {
  sourceType: SourceType;
  externalSourceId: string;
  name: string;
  url?: string | null;
  city?: 'siem_reap' | 'phnom_penh' | null;
}

export interface SourceItemInput {
  sourceType: SourceType;
  externalId: string;
  canonicalUrl?: string | null;
  sourceUrl?: string | null;
  groupId?: string | null;
  groupName?: string | null;
  authorExternalId?: string | null;
  authorName?: string | null;
  authorUrl?: string | null;
  rawText?: string | null;
  rawPayload?: unknown;
  contentHash?: string | null;
  mediaHash?: string | null;
  publishedAt?: string | null;
  classification?: 'HOUSING_SUPPLY' | 'HOUSING_DEMAND' | 'HOUSING_ADJACENT' | 'IRRELEVANT' | 'UNCLASSIFIED' | null;
  parserVersion?: string | null;
  processingRunId?: number | null;
}

export interface SourceIdentifierInput {
  type: SourceIdentifierType;
  rawValue?: string | null;
  normalizedValue: string;
}

export interface SourceItemUpsertResult {
  id: number;
  inserted: boolean;
  updated: boolean;
  unchanged: boolean;
  newVersion: boolean;
}

export interface AiProcessingResultInput {
  sourceItemId: number;
  stage: 'CLASSIFICATION' | 'SUPPLY_EXTRACTION' | 'DEMAND_EXTRACTION';
  provider?: string | null;
  model?: string | null;
  fallbackDepth?: number | null;
  callId?: string | null;
  attemptIndex?: number | null;
  promptVersion?: string | null;
  success?: boolean;
  errorCode?: string | null;
  latencyMs?: number | null;
  inputVersionHash?: string | null;
}

const KHMER24_SELLER_ADDRESS_ORIGIN = 'khmer24_json_ld_seller_address';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function sellerAddress(listing: Record<string, unknown> | undefined): string | undefined {
  return listing?.source_location_origin === KHMER24_SELLER_ADDRESS_ORIGIN && typeof listing.source_location === 'string'
    ? listing.source_location.trim() || undefined : undefined;
}

function withSellerAddress(payload: unknown, address: string | undefined): unknown {
  const raw = asRecord(payload);
  const listing = asRecord(raw?.listing);
  if (!raw || !listing || (!address && !('source_location' in listing) && !('source_location_origin' in listing))) return payload;
  const fields = { ...listing };
  delete fields.source_location;
  delete fields.source_location_origin;
  return { ...raw, listing: {
    ...fields, ...(address ? { source_location: address, source_location_origin: KHMER24_SELLER_ADDRESS_ORIGIN } : {}),
  } };
}

function retainAcquisitionFields(payload: unknown, previous: unknown): unknown {
  const raw = asRecord(payload);
  const listing = asRecord(raw?.listing);
  const oldListing = asRecord(asRecord(previous)?.listing);
  if (!raw || !listing || (!listing.source_text_origin && !oldListing?.source_text_origin
    && !listing.source_price_origin && !oldListing?.source_price_origin)) return payload;
  const retained = { ...listing };
  for (const field of ['source_title', 'raw_text', 'source_text_origin',
    'source_price', 'source_price_currency', 'source_price_origin']) {
    if (oldListing && field in oldListing) retained[field] = oldListing[field];
    else delete retained[field];
  }
  return { ...raw, listing: retained };
}

/** Database operations for the raw ingestion layer. Callers can group writes atomically. */
export class SourceIngestionRepository {
  private transactionDepth = 0;
  private pendingAcquisitionTimes = false;
  constructor(private readonly db: DatabaseSync) {}

  transaction<T>(work: () => T): T {
    this.db.exec('SAVEPOINT source_ingestion');
    this.transactionDepth++;
    try {
      const result = work();
      if (this.transactionDepth === 1 && this.pendingAcquisitionTimes) {
        // All events in an atomic batch become visible together. Stamp them at
        // finalization, after reconciliation and receipt validation, not during
        // an inner savepoint that may later be rolled back.
        const at = Date.now();
        this.db.prepare('UPDATE source_acquisition_observations SET accepted_at_ms=? WHERE accepted_at_ms=-1').run(at);
        this.db.prepare('UPDATE source_acquisition_observations SET resolved_at_ms=? WHERE resolved_at_ms=-1').run(at);
        this.db.prepare('UPDATE source_acquisition_bindings SET bound_at_ms=? WHERE bound_at_ms=-1').run(at);
      }
      this.db.exec('RELEASE source_ingestion');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK TO source_ingestion');
      this.db.exec('RELEASE source_ingestion');
      throw error;
    } finally {
      this.transactionDepth--;
      if (this.transactionDepth === 0) this.pendingAcquisitionTimes = false;
    }
  }

  private acquisitionTimestamp(): number {
    if (!this.transactionDepth) return Date.now();
    this.pendingAcquisitionTimes = true;
    return -1;
  }

  makeSourceKey(identity: Pick<SourceIdentityInput, 'sourceType' | 'externalSourceId'>): string {
    return `${identity.sourceType.toLowerCase()}:${identity.externalSourceId}`;
  }

  upsertSource(identity: SourceIdentityInput): number {
    return this.upsertSourceDetailed(identity).id;
  }

  findSourceId(sourceKey: string): number | undefined {
    const row = this.db.prepare('SELECT id FROM source_registry WHERE source_key = ?').get(sourceKey) as { id: number } | undefined;
    return row?.id;
  }

  upsertSourceDetailed(identity: SourceIdentityInput): { id: number; inserted: boolean } {
    const sourceKey = this.makeSourceKey(identity);
    const existingId = this.findSourceId(sourceKey);
    this.db.prepare(`
      INSERT INTO source_registry (source_key, source_type, external_source_id, name, url, city)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_key) DO UPDATE SET
        name = excluded.name, url = COALESCE(excluded.url, source_registry.url),
        city = COALESCE(excluded.city, source_registry.city),
        updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
    `).run(sourceKey, identity.sourceType, identity.externalSourceId, identity.name,
      identity.url ?? null, identity.city ?? null);
    const row = this.db.prepare('SELECT id FROM source_registry WHERE source_key = ?').get(sourceKey) as { id: number };
    return { id: row.id, inserted: existingId === undefined };
  }

  createRun(runType: 'DISCOVERY' | 'REPLAY' | 'REPARSE' | 'FRESHNESS_CHECK' | 'MANUAL_IMPORT', sourceRegistryId?: number): number {
    const result = this.db.prepare('INSERT INTO processing_runs (run_type, source_registry_id) VALUES (?, ?)')
      .run(runType, sourceRegistryId ?? null);
    return Number(result.lastInsertRowid);
  }

  hasSavedRetryClaim(sourceItemId: number, claimToken: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM saved_listing_retries
      WHERE source_item_id=? AND claim_token=? AND terminal=0 AND next_attempt_at>?
        AND input_revision=(SELECT retry_input_revision FROM source_items WHERE id=source_item_id)`).get(sourceItemId, claimToken, Date.now()));
  }

  completeSavedRetry(sourceItemId: number, claimToken: string): void {
    const result = this.db.prepare(`UPDATE saved_listing_retries SET terminal=1,
      input_revision=(SELECT retry_input_revision FROM source_items WHERE id=source_item_id),
      claim_token=NULL, processing_run_id=NULL, pending_input_hash=NULL, pending_result_json=NULL
      WHERE source_item_id=? AND claim_token=? AND terminal=0 AND next_attempt_at>?`).run(sourceItemId, claimToken, Date.now());
    if (result.changes !== 1) throw new Error('Saved listing retry claim expired');
  }

  recordAiResult(processingRunId: number, result: AiProcessingResultInput): void {
    this.db.prepare(`
      INSERT INTO ai_processing_results
        (processing_run_id, source_item_id, stage, provider, model, fallback_depth, call_id, attempt_index, prompt_version, success, error_code, latency_ms, input_version_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_item_id,stage,call_id,attempt_index) WHERE input_version_hash IS NOT NULL DO NOTHING
    `).run(processingRunId, result.sourceItemId, result.stage, result.provider ?? null,
      result.model ?? null, result.fallbackDepth ?? null, result.callId ?? null, result.attemptIndex ?? null, result.promptVersion ?? null,
      result.success === false ? 0 : 1, result.errorCode ?? null, result.latencyMs ?? null, result.inputVersionHash ?? null);
  }

  recordProviderUsage(input: {
    provider: string; operation: string; requestedItems: number; returnedItems: number;
    failedItems: number; records: number; processingRunId?: number;
    estimatedCost?: number | null; actualCost?: number | null;
  }): void {
    this.db.prepare(`INSERT INTO external_provider_usage
      (provider,operation,requested_items,returned_items,failed_items,records,estimated_cost,actual_cost,processing_run_id)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(input.provider, input.operation, input.requestedItems, input.returnedItems,
      input.failedItems, input.records, input.estimatedCost ?? null, input.actualCost ?? null, input.processingRunId ?? null);
  }

  /**
   * Discovery is natural freshness evidence. It also cancels any pending
   * terminal-page confirmation for that occurrence: a source seen again after
   * the first REMOVED result must never be deactivated from stale evidence.
   */
  recordNaturalRediscovery(sourceItemId: number, observedAt: string): void {
    this.db.prepare(`UPDATE canonical_listing_source_occurrences SET last_seen_at=MAX(last_seen_at,?),
      updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE source_item_id=? AND is_current=1`)
      .run(observedAt, sourceItemId);
    // An observed discovery cancels terminal confirmation only if no later
    // source check has already recorded contrary evidence. This also handles
    // pre-v52 backfilled availability checks with no last_checked_at field.
    this.db.prepare(`UPDATE canonical_listing_source_occurrences SET
      consecutive_terminal_checks=0,terminal_check_last_seen_at=NULL,
      terminal_check_confirm_after_at=NULL,next_check_at=NULL
      WHERE source_item_id=? AND is_current=1
        AND julianday(last_seen_at)<=julianday(?)
        AND (last_checked_at IS NULL OR julianday(last_checked_at)<=julianday(?))
        AND NOT EXISTS (SELECT 1 FROM availability_checks a
          WHERE a.source_occurrence_id=canonical_listing_source_occurrences.id
            AND a.check_type='SOURCE_RECHECK' AND julianday(a.checked_at)>julianday(?))`)
      .run(sourceItemId, observedAt, observedAt, observedAt);
    this.db.prepare(`UPDATE canonical_listings SET last_seen_at=MAX(last_seen_at,?),
      updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now')
      WHERE id IN (SELECT listing_id FROM canonical_listing_source_occurrences WHERE source_item_id=? AND listing_id IS NOT NULL AND is_current=1)`)
      .run(observedAt, sourceItemId);
    this.db.prepare(`UPDATE canonical_properties SET last_observed_at=MAX(COALESCE(last_observed_at,''),?),
      updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now')
      WHERE id IN (SELECT l.property_id FROM canonical_listing_source_occurrences o
        JOIN canonical_listings l ON l.id=o.listing_id WHERE o.source_item_id=? AND o.is_current=1 AND l.property_id IS NOT NULL)`)
      .run(observedAt, sourceItemId);
  }

  /** Ends a derived binding while keeping its occurrence and media history intact. */
  closeCurrentCanonicalBindings(sourceItemId: number, sourceEntityKey: string, endedAt: string): number {
    const rows = this.db.prepare(`SELECT id,listing_id FROM canonical_listing_source_occurrences
      WHERE source_item_id=? AND source_entity_key=? AND is_current=1`).all(sourceItemId, sourceEntityKey) as Array<{ id: number; listing_id: number | null }>;
    if (!rows.length) return 0;
    this.db.prepare(`UPDATE canonical_listing_source_occurrences SET is_current=0,ended_at=?,
      updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE source_item_id=? AND source_entity_key=? AND is_current=1`)
      .run(endedAt, sourceItemId, sourceEntityKey);
    const affectedListings = [...new Set(rows.map((row) => row.listing_id).filter((id): id is number => id !== null))];
    const updatePrimary = this.db.prepare(`UPDATE canonical_listings SET primary_source_occurrence_id=(
      SELECT o.id FROM canonical_listing_source_occurrences o
      JOIN source_items s ON s.id=o.source_item_id
      WHERE o.listing_id=? AND o.is_current=1
      ORDER BY COALESCE(julianday(o.posted_at),julianday(s.published_at)) IS NULL,
        COALESCE(julianday(o.posted_at),julianday(s.published_at)),julianday(o.first_seen_at),o.id LIMIT 1),
      status=CASE WHEN status='active' AND NOT EXISTS(SELECT 1 FROM canonical_listing_source_occurrences o WHERE o.listing_id=? AND o.is_current=1) THEN 'inactive' ELSE status END
      WHERE id=?`);
    for (const listingId of affectedListings) updatePrimary.run(listingId, listingId, listingId);
    return rows.length;
  }

  hasRepostAssignment(sourceItemId: number, algorithmVersion = 'repost-v1'): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM dedupe_cluster_members m JOIN dedupe_clusters c ON c.id=m.cluster_id
      WHERE m.source_item_id=? AND c.algorithm_version=? AND c.entity_type IN ('SUPPLY_REPOST','DEMAND_REPOST') LIMIT 1`)
      .get(sourceItemId, algorithmVersion));
  }

  hasCurrentCanonicalOccurrence(sourceItemId: number, sourceEntityKey = 'canonical-dedupe-v1'): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM canonical_listing_source_occurrences
      WHERE source_item_id=? AND source_entity_key=? AND is_current=1 LIMIT 1`).get(sourceItemId, sourceEntityKey));
  }

  hasCurrentCanonicalBinding(sourceItemId:number,contentHash:string|null,mediaHash:string|null,sourceEntityKey='canonical-dedupe-v1'):boolean{
    return Boolean(this.db.prepare(`SELECT 1 FROM canonical_listing_source_occurrences WHERE source_item_id=? AND source_entity_key=?
      AND is_current=1 AND content_hash IS ? AND media_hash IS ? LIMIT 1`).get(sourceItemId,sourceEntityKey,contentHash,mediaHash));
  }

  hasAcceptedAcquisition(sourceItemId: number, method: IngestionMethod, key: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM source_acquisition_observations
      WHERE method=? AND acquisition_run_key=? AND source_item_id=?`).get(method, key, sourceItemId));
  }

  recordAcquisition(runId: number, key: string, method: IngestionMethod, observedAt: string, upsert: SourceItemUpsertResult): void {
    this.db.prepare(`INSERT INTO source_acquisition_observations
      (run_id,acquisition_run_key,source_item_id,source_registry_id,method,observed_at_ms,input_revision,classification,source_change,accepted_at_ms)
      SELECT ?,?,id,source_registry_id,?,?,retry_input_revision,COALESCE(classification,'UNCLASSIFIED'),?,?
      FROM source_items WHERE id=?
      ON CONFLICT(method,acquisition_run_key,source_item_id) DO NOTHING`)
      .run(runId, key, method, Date.parse(observedAt), upsert.inserted ? 'new' : upsert.updated ? 'updated' : 'unchanged', this.acquisitionTimestamp(), upsert.id);
  }

  resolveAcquisitionRevision(sourceItemId: number, previousRevision: number): void {
    // The caller has fenced the exact saved or rediscovered source input.
    // Carry unresolved observations across processing-only revision changes;
    // record a resolution timestamp only when classification succeeds.
    this.db.prepare(`UPDATE source_acquisition_observations
      SET resolved_input_revision=(SELECT retry_input_revision FROM source_items WHERE id=?),
        classification=COALESCE((SELECT classification FROM source_items WHERE id=?),'UNCLASSIFIED'),
        resolved_at_ms=CASE WHEN (SELECT classification FROM source_items WHERE id=?) <> 'UNCLASSIFIED'
          THEN ? ELSE resolved_at_ms END
      WHERE source_item_id=? AND classification='UNCLASSIFIED'
        AND COALESCE(resolved_input_revision,input_revision)=?
        AND EXISTS (SELECT 1 FROM source_items s WHERE s.id=? AND
          (s.retry_input_revision<>? OR s.classification<>'UNCLASSIFIED'))`)
      .run(sourceItemId, sourceItemId, sourceItemId, this.acquisitionTimestamp(), sourceItemId, previousRevision, sourceItemId, previousRevision);
  }

  canonicalCreationWatermarks(): { property: number; listing: number } {
    const sequence = this.db.prepare('SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name=?),0) AS id');
    return { property: Number(sequence.get('canonical_properties')?.id), listing: Number(sequence.get('canonical_listings')?.id) };
  }

  recordAcquisitionBindings(sourceItemIds: number[], before: { property: number; listing: number }): void {
    const associations = this.db.prepare(`SELECT o.id AS observationId,l.id AS listingId,l.property_id AS propertyId,o.observed_at_ms AS observedAt
      FROM source_acquisition_observations o JOIN source_items s ON s.id=o.source_item_id
      JOIN canonical_listing_source_occurrences c ON c.source_item_id=s.id AND c.is_current=1
        AND c.source_entity_key='canonical-dedupe-v1' AND c.content_hash IS s.content_hash AND c.media_hash IS s.media_hash
      JOIN canonical_listings l ON l.id=c.listing_id
      WHERE o.source_item_id=? AND o.classification='HOUSING_SUPPLY'
        AND COALESCE(o.resolved_input_revision,o.input_revision)=s.retry_input_revision
        AND NOT EXISTS (SELECT 1 FROM source_acquisition_bindings b WHERE b.observation_id=o.id)`);
    const rows = sourceItemIds.flatMap(id => associations.all(id) as Array<{ observationId: number; listingId: number; propertyId: number | null; observedAt: number }>);
    rows.sort((a,b) => a.observedAt-b.observedAt || a.observationId-b.observationId);
    const insert = this.db.prepare(`INSERT INTO source_acquisition_bindings
      (observation_id,entity_type,entity_id,created_in_run,bound_at_ms)
      VALUES(?,?,?,CASE WHEN ? AND NOT EXISTS(SELECT 1 FROM source_acquisition_bindings
        WHERE entity_type=? AND entity_id=? AND created_in_run=1) THEN 1 ELSE 0 END,?)
      ON CONFLICT(observation_id,entity_type,entity_id) DO NOTHING`);
    for (const row of rows) {
      insert.run(row.observationId, 'listing', row.listingId, Number(row.listingId > before.listing), 'listing', row.listingId, this.acquisitionTimestamp());
      if (row.propertyId !== null) insert.run(row.observationId, 'property', row.propertyId,
        Number(row.propertyId > before.property), 'property', row.propertyId, this.acquisitionTimestamp());
    }
  }

  /** Applies only explicit, high-confidence unavailability language in edited source content. */
  recordExplicitAvailabilityEdit(sourceItemId: number, rawText: string, observedAt: string): number {
    const text = rawText.normalize('NFKC').toLowerCase();
    // A normal "for rent" title may remain in an edited, explicitly rented post.
    // Negated rental phrases cannot by themselves establish unavailability.
    const negatedRental = /\b(?:not|never)\s+rented\b|\blooking for rent\b/.test(text);
    const removed = /\b(?:not available|no longer available|unavailable)\b/.test(text);
    const rented = removed || (!negatedRental && /\b(?:already\s+)?(?:rented|taken)\b/.test(text));
    const available = !rented && /\bavailable\b/.test(text);
    if (!rented && !available) return 0;
    const rows = this.db.prepare(`SELECT o.id AS occurrence_id,o.listing_id,l.availability_status,
      o.availability_signal,o.availability_signal_at
      FROM canonical_listing_source_occurrences o JOIN canonical_listings l ON l.id=o.listing_id
      WHERE o.source_item_id=? AND o.is_current=1 AND o.listing_id IS NOT NULL`).all(sourceItemId) as Array<{
        occurrence_id: number; listing_id: number; availability_status: string | null;
        availability_signal: string | null; availability_signal_at: string | null;
      }>;
    const status=rented?'rented':'available';const signal=rented?'unavailable':'available';const result=rented?'UNAVAILABLE':'ALIVE';
    const updateOccurrence = this.db.prepare(`UPDATE canonical_listing_source_occurrences SET availability_signal=?,availability_signal_at=?,
      updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?`);
    const updateListing = this.db.prepare(`UPDATE canonical_listings SET availability_status=?,availability_last_confirmed_at=?,
      updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?`);
    const check = this.db.prepare(`INSERT INTO availability_checks(listing_id,source_occurrence_id,check_type,provider,previous_status,new_status,result,checked_at,raw_response)
      VALUES(?,?,'CONTENT_CHANGE','SOURCE_CONTENT',?,?,?, ?,?)`);
    for (const row of rows) {
      // An older replay must not undo a later confirmation from the same source.
      if (row.availability_signal_at && Date.parse(row.availability_signal_at) > Date.parse(observedAt)) continue;
      updateOccurrence.run(signal, observedAt, row.occurrence_id);
      // One republished occurrence cannot invalidate independent, currently
      // available evidence. Stale confirmations (>30 days) do not veto removal.
      const evidence = this.db.prepare(`SELECT availability_signal,availability_signal_at
        FROM canonical_listing_source_occurrences WHERE listing_id=? AND is_current=1
          AND availability_signal IN ('available','unavailable') AND availability_signal_at IS NOT NULL
          AND julianday(availability_signal_at)>=julianday(?)-30`).all(row.listing_id, observedAt) as Array<{
            availability_signal: string; availability_signal_at: string;
          }>;
      const best = evidence.find((entry) => entry.availability_signal === 'available');
      const nextStatus = best ? 'available' : evidence.length ? 'rented' : status;
      const confirmationAt = (evidence.filter((entry) => entry.availability_signal === (best ? 'available' : 'unavailable'))
        .map((entry) => entry.availability_signal_at).sort().at(-1)) ?? observedAt;
      updateListing.run(nextStatus, confirmationAt, row.listing_id);
      if (row.availability_signal !== signal) {
        check.run(row.listing_id, row.occurrence_id, row.availability_status ?? 'unknown', nextStatus, result, observedAt, rawText.slice(0, 2000));
      }
    }
    return rows.length;
  }

  finishRun(runId: number, counts: { input: number; processed: number; success: number; failed: number }): void {
    this.db.prepare(`
      UPDATE processing_runs SET finished_at=strftime('%Y-%m-%dT%H:%M:%SZ','now'),
        items_input=?, items_processed=?, items_success=?, items_failed=?,
        status=?, error_summary=? WHERE id=?
    `).run(counts.input, counts.processed, counts.success, counts.failed,
      counts.failed > 0 && counts.success === 0 ? 'failed' : 'completed',
      counts.failed ? `${counts.failed} item(s) failed; see replay report` : null, runId);
  }

  addRunSourceCounts(runId: number, sourceId: number, method: IngestionMethod,
    counts: { input: number; success: number; failed: number }): void {
    this.db.prepare(`
      INSERT INTO processing_run_sources
        (processing_run_id, source_registry_id, ingestion_method, records_input, records_success, records_failed)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(processing_run_id, source_registry_id, ingestion_method) DO UPDATE SET
        records_input=excluded.records_input, records_success=excluded.records_success,
        records_failed=excluded.records_failed,
        updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now')
    `).run(runId, sourceId, method, counts.input, counts.success, counts.failed);
  }

  upsertRunSource(runId: number, sourceRegistryId: number, method: IngestionMethod): void {
    this.db.prepare(`
      INSERT INTO processing_run_sources (processing_run_id, source_registry_id, ingestion_method)
      VALUES (?, ?, ?)
      ON CONFLICT(processing_run_id, source_registry_id, ingestion_method) DO NOTHING
    `).run(runId, sourceRegistryId, method);
  }

  upsertSourceItem(sourceRegistryId: number, item: SourceItemInput, observedAt = new Date().toISOString()): number {
    return this.upsertSourceItemDetailed(sourceRegistryId, item, observedAt).id;
  }

  previewSourceItem(sourceRegistryId: number, externalId: string, contentHash?: string | null, mediaHash?: string | null): 'new' | 'updated' | 'unchanged' {
    if (!sourceRegistryId) return 'new';
    const row = this.db.prepare(`SELECT content_hash,media_hash FROM source_items WHERE source_registry_id=? AND external_id=?`)
      .get(sourceRegistryId, externalId) as { content_hash: string | null; media_hash: string | null } | undefined;
    if (!row) return 'new';
    return row.content_hash === (contentHash ?? null) && row.media_hash === (mediaHash ?? null) ? 'unchanged' : 'updated';
  }

  findSourceItemState(sourceRegistryId: number, externalId: string): { id: number; classification: string | null;
    contentHash: string | null; mediaHash: string | null; rawPayloadJson: string; rawText: string | null;
    lastSeenAt: string; publishedAt: string | null; inputRevision: number } | undefined {
    return this.db.prepare('SELECT id,classification,content_hash AS contentHash,media_hash AS mediaHash,raw_payload_json AS rawPayloadJson,raw_text AS rawText,last_seen_at AS lastSeenAt,published_at AS publishedAt,retry_input_revision AS inputRevision FROM source_items WHERE source_registry_id=? AND external_id=?')
      .get(sourceRegistryId, externalId) as { id: number; classification: string | null; contentHash: string | null;
        mediaHash: string | null; rawPayloadJson: string; rawText: string | null; lastSeenAt: string; publishedAt: string | null; inputRevision: number } | undefined;
  }

  upsertSourceItemDetailed(sourceRegistryId: number, item: SourceItemInput, observedAt = new Date().toISOString(),
    verifiedMapPin?: { latitude: number; longitude: number; mapsUrl?: string },
    facebookPhotoUrlsRefreshed = false, acceptRetryPayload = false): SourceItemUpsertResult {
    const rawPayload = item.rawPayload ?? {};
    const incomingAddress = item.sourceType === 'KHMER24' ? sellerAddress(asRecord(asRecord(rawPayload)?.listing)) : undefined;
    const payload = JSON.stringify(item.sourceType === 'KHMER24' ? withSellerAddress(rawPayload, incomingAddress) : rawPayload);
    const existing = this.db.prepare(`
      SELECT id, content_hash, raw_text, raw_payload_json, media_hash, last_seen_at, classification
      FROM source_items WHERE source_registry_id = ? AND external_id = ?
    `).get(sourceRegistryId, item.externalId) as {
      id: number; content_hash: string | null; raw_text: string | null;
      raw_payload_json: string; media_hash: string | null; last_seen_at: string;
      classification: SourceItemInput['classification'];
    } | undefined;

    const changed = Boolean(existing && (existing.content_hash !== item.contentHash || existing.media_hash !== (item.mediaHash ?? null)));
    if (existing && !changed) {
      let previousPayload: unknown;
      try { previousPayload = JSON.parse(existing.raw_payload_json); } catch { /* A fresh acquisition can repair malformed historical JSON. */ }
      const recoveredAcquisition = item.sourceType === 'KHMER24' && !acceptRetryPayload
        && Date.parse(observedAt) >= Date.parse(existing.last_seen_at)
        && khmer24AcquisitionChanged(previousPayload, existing.raw_text, rawPayload, item.rawText ?? null);
      const recoveredClassification = Boolean(
        (existing.classification === 'UNCLASSIFIED' || existing.classification == null) &&
        item.classification && item.classification !== 'UNCLASSIFIED',
      );
      // A discovery re-read is not a new source version. Keep the last accepted
      // payload/parser facts intact: a transport/parser-only difference must
      // not silently replace richer canonical extraction data. A previously
      // unclassified item may accept a successful AI retry without a new
      // source-content version.
      // A source-verified pin is an exception: only those two location fields
      // may change without a content/media version or another AI invocation.
      let retainedPayload = recoveredAcquisition || recoveredClassification || facebookPhotoUrlsRefreshed || acceptRetryPayload ? payload : existing.raw_payload_json;
      if (item.sourceType === 'KHMER24' && (recoveredClassification || verifiedMapPin)) {
        try {
          const oldRaw: unknown = JSON.parse(existing.raw_payload_json);
          if (oldRaw && typeof oldRaw === 'object' && !Array.isArray(oldRaw)) {
            const previous = oldRaw as Record<string, unknown>;
            const raw = recoveredClassification || recoveredAcquisition ? asRecord(rawPayload) ?? previous : previous;
            const oldFacts = previous.listingExtraction;
            const prior = oldFacts && typeof oldFacts === 'object' && !Array.isArray(oldFacts)
              ? oldFacts as Record<string, unknown> : {};
            const currentFacts = raw.listingExtraction;
            const current = currentFacts && typeof currentFacts === 'object' && !Array.isArray(currentFacts)
              ? currentFacts as Record<string, unknown> : {};
            const oldPin = typeof prior.latitude === 'number' && typeof prior.longitude === 'number'
              && Number.isFinite(prior.latitude) && Number.isFinite(prior.longitude)
              ? { latitude: prior.latitude, longitude: prior.longitude } : null;
            const newPin = observedAt >= existing.last_seen_at ? verifiedMapPin : undefined;
            const pin = newPin ?? (recoveredClassification ? oldPin : null);
            if (pin) {
              const listing = raw.listing;
              const mapsUrl = newPin ? newPin.mapsUrl : prior.maps_url;
              retainedPayload = JSON.stringify({ ...raw,
                ...(listing && typeof listing === 'object' && !Array.isArray(listing) ? {
                  listing: { ...listing, latitude: pin.latitude, longitude: pin.longitude, maps_url: mapsUrl },
                } : {}),
                listingExtraction: {
                ...current, latitude: pin.latitude, longitude: pin.longitude,
                maps_url: mapsUrl,
              } });
            }
          }
        } catch { /* Preserve the original payload if historical JSON is invalid. */ }
      }
      if (item.sourceType === 'KHMER24') {
        // The JSON-LD seller address is source metadata, never a property
        // address. A rediscovery can add it without replacing extracted facts
        // or rewriting the immutable version used by earlier processing runs.
        try {
          const previous = asRecord(JSON.parse(existing.raw_payload_json));
          const priorAddress = sellerAddress(asRecord(previous?.listing));
          const newAddress = !acceptRetryPayload && Date.parse(observedAt) >= Date.parse(existing.last_seen_at)
            ? incomingAddress : undefined;
          const retained: unknown = JSON.parse(retainedPayload);
          const withAcquisition = recoveredAcquisition ? retained : retainAcquisitionFields(retained, previous);
          const normalized = withSellerAddress(withAcquisition, newAddress ?? priorAddress);
          if (normalized !== retained) retainedPayload = JSON.stringify(normalized);
        } catch { /* Leave malformed historical payloads untouched. */ }
      }
      this.db.prepare(`UPDATE source_items SET published_at=COALESCE(?,published_at),
        raw_text=?, raw_payload_json=?, last_seen_at=MAX(last_seen_at,?),
        classification=COALESCE(?,classification), parser_version=COALESCE(?,parser_version),
        processing_run_id=COALESCE(?,processing_run_id),
        updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?`)
        .run(item.publishedAt ?? null, recoveredAcquisition ? item.rawText ?? null : existing.raw_text, retainedPayload, observedAt,
          recoveredClassification || recoveredAcquisition ? item.classification ?? 'UNCLASSIFIED' : null,
          recoveredClassification || recoveredAcquisition ? item.parserVersion ?? null : null,
          item.processingRunId ?? null, existing.id);
      const updated = recoveredAcquisition || recoveredClassification || acceptRetryPayload;
      return { id: existing.id, inserted: false, updated, unchanged: !updated, newVersion: false };
    }
    if (existing && changed) {
      this.db.prepare(`
        INSERT OR IGNORE INTO source_item_versions
          (source_item_id, content_hash, raw_text, raw_payload_json, media_hash, observed_at, parser_version)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(existing.id, existing.content_hash, existing.raw_text, existing.raw_payload_json,
        existing.media_hash, observedAt, item.parserVersion ?? null);
    }

    this.db.prepare(`
      INSERT INTO source_items (
        source_registry_id, source_type, external_id, canonical_url, source_url,
        group_id, group_name, author_external_id, author_name, author_url,
        raw_text, raw_payload_json, content_hash, media_hash, published_at,
        last_seen_at, classification, parser_version, processing_run_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_registry_id, external_id) DO UPDATE SET
        canonical_url=excluded.canonical_url, source_url=excluded.source_url,
        group_id=excluded.group_id, group_name=excluded.group_name,
        author_external_id=excluded.author_external_id, author_name=excluded.author_name,
        author_url=excluded.author_url, raw_text=excluded.raw_text,
        raw_payload_json=excluded.raw_payload_json, content_hash=excluded.content_hash,
        media_hash=excluded.media_hash, published_at=COALESCE(excluded.published_at, source_items.published_at),
        last_seen_at=MAX(source_items.last_seen_at,excluded.last_seen_at),
        classification=COALESCE(excluded.classification, source_items.classification),
        parser_version=excluded.parser_version,
        processing_run_id=COALESCE(excluded.processing_run_id, source_items.processing_run_id),
        updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now')
    `).run(sourceRegistryId, item.sourceType, item.externalId, item.canonicalUrl ?? null,
      item.sourceUrl ?? null, item.groupId ?? null, item.groupName ?? null,
      item.authorExternalId ?? null, item.authorName ?? null, item.authorUrl ?? null,
      item.rawText ?? null, payload, item.contentHash ?? null, item.mediaHash ?? null,
      item.publishedAt ?? null, observedAt, item.classification ?? null,
      item.parserVersion ?? null, item.processingRunId ?? null);

    const row = this.db.prepare('SELECT id FROM source_items WHERE source_registry_id = ? AND external_id = ?')
      .get(sourceRegistryId, item.externalId) as { id: number };
    const isNew = !existing;
    const isChanged = Boolean(existing && changed);
    const newVersion = !existing || changed;
    if (newVersion) {
      this.db.prepare(`
        INSERT OR IGNORE INTO source_item_versions
          (source_item_id, content_hash, raw_text, raw_payload_json, media_hash, observed_at, parser_version)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(row.id, item.contentHash ?? null, item.rawText ?? null, payload,
        item.mediaHash ?? null, observedAt, item.parserVersion ?? null);
    }
    return { id: row.id, inserted: isNew, updated: isChanged, unchanged: Boolean(existing && !changed), newVersion };
  }

  replaceIdentifiers(sourceItemId: number, identifiers: SourceIdentifierInput[]): void {
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO source_item_identifiers (source_item_id, type, raw_value, normalized_value)
      VALUES (?, ?, ?, ?)
    `);
    this.transaction(() => {
      this.db.prepare('DELETE FROM source_item_identifiers WHERE source_item_id = ?').run(sourceItemId);
      for (const identifier of identifiers) {
        if (identifier.normalizedValue.trim()) {
          insert.run(sourceItemId, identifier.type, identifier.rawValue ?? null, identifier.normalizedValue.trim());
        }
      }
    });
  }
}
