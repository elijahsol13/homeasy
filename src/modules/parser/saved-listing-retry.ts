import type { AppContainer } from '../../container';
import { createHash, randomUUID } from 'node:crypto';
import { setInterval, clearInterval } from 'node:timers';
import { RawListingSchema } from './schemas';
import { FacebookLiveAdapter, Khmer24LiveAdapter, type LiveListingEnvelope } from './live-source-adapters';
import { batchExtractFbPosts, parseFacebookPostText } from './facebook.scraper';
import { classifyKhmer24Listing, enrichListingsWithLLM } from './khmer24.scraper';
import { isNonRealEstateSpam } from './spam-detector';
import { persistedSourceEvidence } from './khmer24-source-text';
import type { ListingExtractionAttempt } from './canonical-listing-extractor';
import { RETRY_ELIGIBLE_SOURCE } from '../../database/saved-listing-retry-eligibility';

interface SavedSource {
  id: number;
  source_registry_id: number;
  source_type: 'FACEBOOK_GROUP' | 'KHMER24';
  content_hash: string | null;
  media_hash: string | null;
  raw_payload_json: string;
  raw_text: string | null;
  last_seen_at: string;
  input_revision: number;
  attempts: number;
}

interface RetryWork {
  input_revision: number;
  claim_token: string | null;
  processing_run_id: number | null;
  pending_input_hash: string | null;
  pending_result_json: string | null;
}

const CLAIM_DURATION_MS = 15 * 60_000;
const CLAIM_RENEWAL_MS = 60_000;
const MAX_FAILED_CYCLES = 8;
const RETRY_LIMIT_REASON = 'Saved listing retry limit reached; manual review required';
const INVALID_INPUT_REASON = 'Saved listing input invalid; manual review required';
const UNCERTAIN_SOURCE_TEXT_REASON = 'Saved Khmer24 source text provenance uncertain; manual review required';

function fingerprint(source: SavedSource): string {
  return createHash('sha256').update(JSON.stringify([
    source.content_hash, source.media_hash, source.raw_text, source.raw_payload_json,
  ])).digest('hex');
}

type Processor = (source: SavedSource['source_type'], envelope: LiveListingEnvelope,
  observe: (attempt: ListingExtractionAttempt) => void, defer: (retryAt: number) => void) => Promise<LiveListingEnvelope | null>;

async function extractSavedListing(source: SavedSource['source_type'], envelope: LiveListingEnvelope,
  observe: (attempt: ListingExtractionAttempt) => void, defer: (retryAt: number) => void): Promise<LiveListingEnvelope | null> {
  const listing = envelope.listing;
  if (source === 'KHMER24') {
    const [enriched] = await enrichListingsWithLLM([listing], { inclusive: true, savedSource: true, onAttempt: (_id, attempt) => observe(attempt), onRetry: (_id, retryAt) => defer(retryAt) });
    if (!enriched || enriched.review_reason === 'LLM extraction unavailable') return null;
    return { ...envelope, processingError: undefined, listing: { ...enriched, raw_text: listing.raw_text,
      source_title: listing.source_title, source_text_origin: listing.source_text_origin }, classification: classifyKhmer24Listing(enriched) };
  }
  const text = listing.raw_text ?? '';
  const url = listing.source_url ?? listing.url;
  if (!url || !envelope.sourceUrl) throw new Error('Saved Facebook post has no source URL');
  if (isNonRealEstateSpam(text.slice(0, 100), text).isSpam) return { ...envelope, classification: 'IRRELEVANT' };
  const commerce = listing.price_hint != null || listing.commerce_location ? {
    priceText: listing.price_hint != null ? `${listing.price_hint_currency ?? ''} ${listing.price_hint}` : '',
    locationText: listing.commerce_location ?? '',
  } : undefined;
  const extracted = (await batchExtractFbPosts([{ postUrl: url, text, photos: listing.photos, commerce }],
    (_id, attempt) => observe(attempt), (_id, retryAt) => defer(retryAt))).get(0);
  if (!extracted) return null;
  const parsed = await parseFacebookPostText(text, {
    name: envelope.sourceName, url: envelope.sourceUrl,
    city: listing.city === 'phnom_penh' ? 'phnom_penh' : 'siem_reap',
  }, url, listing.photos, undefined, extracted, commerce, listing.facebook_post_id);
  if (!parsed) return { ...envelope, classification: extracted.is_real_estate === false || extracted.category === 'land'
    ? 'IRRELEVANT' : 'UNCLASSIFIED' };
  return { ...envelope, processingError: undefined, listing: { ...parsed, posted_at: listing.posted_at, photos: listing.photos },
    classification: parsed.is_real_estate === true ? 'HOUSING_SUPPLY' : parsed.is_real_estate === false ? 'IRRELEVANT' : 'UNCLASSIFIED' };
}

/** A persistent lease and retry deadline for each saved source version. The source
 * itself remains in source_items, including when every model is unavailable. */
export class SavedListingRetryWorker {
  constructor(private readonly container: AppContainer, private readonly process: Processor = extractSavedListing) {}

  async runOne(now = Date.now()): Promise<boolean> {
    const { db, ingestionService, sourceIngestionRepo } = this.container;
    const claimToken = randomUUID();
    let processingRunId: number | undefined;
    let savedResult: string | null = null;
    const finishFailedRun = (runId: number, source: Pick<SavedSource, 'source_registry_id' | 'source_type'>) => {
      const run = db.prepare('SELECT status FROM processing_runs WHERE id=?').get(runId);
      if (run?.status !== 'running') return;
      const counts = { input: 1, processed: 1, success: 0, failed: 1 };
      sourceIngestionRepo.addRunSourceCounts(runId, source.source_registry_id,
        source.source_type === 'FACEBOOK_GROUP' ? 'CAMOUFOX' : 'KHMER24_SCRAPER', counts);
      sourceIngestionRepo.finishRun(runId, counts);
    };
    const recordTerminalFailure = (source: SavedSource, runId: number | undefined, reason: string) => {
      const failedRunId = runId ?? sourceIngestionRepo.createRun('REPARSE', source.source_registry_id);
      finishFailedRun(failedRunId, source);
      db.prepare('UPDATE processing_runs SET error_summary=? WHERE id=?').run(reason, failedRunId);
      db.prepare('UPDATE saved_listing_retries SET processing_run_id=? WHERE source_item_id=?')
        .run(failedRunId, source.id);
    };
    // Replay and claim under one write lock: a late provider outcome cannot
    // enter the journal between the replay and interrupted-claim accounting.
    db.exec('BEGIN IMMEDIATE');
    let source: SavedSource | undefined;
    let stoppedInterruptedClaim = false;
    let replaying = true;
    try {
      const entries = db.prepare(`SELECT id, source_item_id, processing_run_id, input_version_hash, attempt_json
        FROM saved_listing_retry_attempt_journal ORDER BY id LIMIT 32`).all() as Array<{
          id: number; source_item_id: number; processing_run_id: number;
          input_version_hash: string; attempt_json: string;
        }>;
      for (const entry of entries) {
        const attempt = JSON.parse(entry.attempt_json) as ListingExtractionAttempt;
        sourceIngestionRepo.recordAiResult(entry.processing_run_id, {
          sourceItemId: entry.source_item_id, ...attempt, inputVersionHash: entry.input_version_hash,
        });
        db.prepare('DELETE FROM saved_listing_retry_attempt_journal WHERE id=?').run(entry.id);
      }
      if (db.prepare('SELECT 1 FROM saved_listing_retry_attempt_journal LIMIT 1').get()) {
        db.exec('COMMIT');
        return false;
      }
      replaying = false;
      // Independent discovery can resolve a source before its interrupted retry
      // becomes due. Retire only the expired runs explicitly owned by such rows.
      const abandoned = db.prepare(`SELECT s.id, s.source_registry_id, s.source_type, r.processing_run_id
        FROM saved_listing_retries r JOIN source_items s ON s.id=r.source_item_id
        WHERE r.terminal=0 AND r.next_attempt_at<=? AND r.processing_run_id IS NOT NULL
          AND (NOT (${RETRY_ELIGIBLE_SOURCE}) OR s.content_hash IS NOT r.content_hash
            OR s.media_hash IS NOT r.media_hash OR s.retry_input_revision<>r.input_revision)
        ORDER BY r.next_attempt_at LIMIT 32`).all(now) as Array<Pick<SavedSource, 'id' | 'source_registry_id' | 'source_type'> & { processing_run_id: number }>;
      for (const entry of abandoned) {
        finishFailedRun(entry.processing_run_id, entry);
        db.prepare(`UPDATE saved_listing_retries SET claim_token=NULL, processing_run_id=NULL,
          pending_input_hash=NULL, pending_result_json=NULL WHERE source_item_id=?`).run(entry.id);
      }
      source = db.prepare(`SELECT s.id, s.source_registry_id, s.source_type, s.content_hash, s.media_hash, s.raw_payload_json, s.raw_text, s.last_seen_at,
        s.retry_input_revision AS input_revision, COALESCE(r.attempts, 0) AS attempts
        FROM source_items s LEFT JOIN saved_listing_retries r ON r.source_item_id=s.id
          AND r.content_hash IS s.content_hash AND r.media_hash IS s.media_hash
          AND r.input_revision=s.retry_input_revision
        WHERE ${RETRY_ELIGIBLE_SOURCE}
          AND (r.source_item_id IS NULL OR (r.terminal=0 AND r.next_attempt_at<=?))
        ORDER BY COALESCE(r.next_attempt_at,0), s.id LIMIT 1`).get(now) as SavedSource | undefined;
      if (source) {
        const previous = db.prepare(`SELECT input_revision, claim_token, processing_run_id, pending_input_hash, pending_result_json
          FROM saved_listing_retries WHERE source_item_id=?`).get(source.id) as RetryWork | undefined;
        const inputVersionHash = fingerprint(source);
        const sameRevision = previous?.input_revision === source.input_revision;
        const resume = sameRevision && previous?.pending_input_hash === inputVersionHash && previous.pending_result_json !== null;
        let interruptedFailure = false;
        if (resume) {
          savedResult = previous.pending_result_json;
          processingRunId = previous.processing_run_id ?? undefined;
        } else if (previous?.processing_run_id != null) {
          // A claim left behind after a provider attempt was journaled has not
          // completed its failure accounting. Count the interrupted cycle once,
          // only for evidence attributable to this exact source version.
          if (sameRevision && previous.claim_token !== null && db.prepare(`SELECT 1 FROM ai_processing_results
            WHERE processing_run_id=? AND source_item_id=? AND input_version_hash=? LIMIT 1`)
            .get(previous.processing_run_id, source.id, inputVersionHash)) {
            source.attempts += 1;
            interruptedFailure = true;
          }
          finishFailedRun(previous.processing_run_id, source);
        }
        if (interruptedFailure && source.attempts >= MAX_FAILED_CYCLES) {
          db.prepare(`UPDATE saved_listing_retries SET attempts=?, terminal=1, claim_token=NULL,
            pending_input_hash=NULL, pending_result_json=NULL WHERE source_item_id=?`)
            .run(source.attempts, source.id);
          recordTerminalFailure(source, previous?.processing_run_id ?? undefined, RETRY_LIMIT_REASON);
          stoppedInterruptedClaim = true;
          source = undefined;
        } else db.prepare(`INSERT INTO saved_listing_retries (source_item_id,content_hash,media_hash,input_revision,attempts,next_attempt_at,
          terminal,claim_token,processing_run_id,pending_input_hash,pending_result_json)
          VALUES (?,?,?,?,?,?,0,?,?,?,?)
          ON CONFLICT(source_item_id) DO UPDATE SET content_hash=excluded.content_hash, media_hash=excluded.media_hash,
          input_revision=excluded.input_revision,
          attempts=excluded.attempts, next_attempt_at=excluded.next_attempt_at, terminal=0,
          claim_token=excluded.claim_token,processing_run_id=excluded.processing_run_id,
          pending_input_hash=excluded.pending_input_hash,pending_result_json=excluded.pending_result_json`)
          .run(source.id, source.content_hash, source.media_hash, source.input_revision, source.attempts, now + CLAIM_DURATION_MS,
            claimToken, processingRunId ?? null, resume ? inputVersionHash : null, savedResult);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      if (replaying) {
        console.warn(`Saved listing retry attempt journal replay failed: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
      throw error;
    }
    if (!source) return stoppedInterruptedClaim;
    const claimed = source;
    const inputVersionHash = fingerprint(claimed);
    const ingestionMethod = claimed.source_type === 'FACEBOOK_GROUP' ? 'CAMOUFOX' : 'KHMER24_SCRAPER';
    const pendingAttempts: ListingExtractionAttempt[] = [];
    let ingestionFinished = false;
    let pendingApplication = savedResult !== null;
    let providerRetryAt = 0;
    let observedAttempt = false;
    let workFailed = false;
    let parsingInput = true;
    let invalidInputReason: string | null = null;
    const renewClaim = () => {
      const currentTime = Date.now();
      const renewed = db.prepare(`UPDATE saved_listing_retries SET next_attempt_at=MAX(next_attempt_at,?)
        WHERE source_item_id=? AND claim_token=? AND terminal=0 AND next_attempt_at>?
          AND input_revision=(SELECT retry_input_revision FROM source_items WHERE id=source_item_id)`)
        .run(currentTime + CLAIM_DURATION_MS, claimed.id, claimToken, currentTime);
      if (renewed.changes !== 1) throw new Error('Saved listing retry claim expired');
    };
    const leaseTimer = setInterval(() => {
      try { renewClaim(); }
      catch (error) {
        console.warn(`Saved listing retry ${claimed.id} claim renewal failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }, CLAIM_RENEWAL_MS);
    leaseTimer.unref();
    const persistAttempts = () => {
      if (!pendingAttempts.length) return;
      const persist = (journal: boolean) => sourceIngestionRepo.transaction(() => {
        const runId = processingRunId ?? sourceIngestionRepo.createRun('REPARSE', claimed.source_registry_id);
        for (const attempt of pendingAttempts) {
          if (journal) {
            db.prepare(`INSERT INTO saved_listing_retry_attempt_journal
              (source_item_id,processing_run_id,input_version_hash,stage,call_id,attempt_index,attempt_json)
              VALUES(?,?,?,?,?,?,?) ON CONFLICT(source_item_id,stage,call_id,attempt_index) DO NOTHING`)
              .run(claimed.id, runId, inputVersionHash, attempt.stage, attempt.callId,
                attempt.attemptIndex, JSON.stringify(attempt));
          } else {
            sourceIngestionRepo.recordAiResult(runId, { sourceItemId: claimed.id, ...attempt, inputVersionHash });
          }
        }
        // Link even an expired, unreclaimed claim for failure accounting only.
        // Application and scheduling still require a live lease.
        const attached = db.prepare(`UPDATE saved_listing_retries SET processing_run_id=?
          WHERE source_item_id=? AND claim_token=? AND terminal=0`)
          .run(runId, claimed.id, claimToken);
        // A replaced claim cannot be modified. Preserve its actual outcome
        // and close an unattached run atomically.
        if (attached.changes !== 1 && !db.prepare(`SELECT 1 FROM saved_listing_retries
          WHERE processing_run_id=? AND terminal=0 LIMIT 1`).get(runId)) {
          finishFailedRun(runId, claimed);
        }
        return runId;
      });
      try {
        processingRunId = persist(false);
        pendingAttempts.length = 0;
      } catch (error) {
        console.warn(`Saved listing retry ${claimed.id} attempt telemetry failed: ${error instanceof Error ? error.message : String(error)}`);
        try {
          processingRunId = persist(true);
          pendingAttempts.length = 0;
        } catch (journalError) {
          console.warn(`Saved listing retry ${claimed.id} attempt journal write failed: ${journalError instanceof Error ? journalError.message : String(journalError)}`);
        }
      }
    };
    try {
      const envelope = JSON.parse(source.raw_payload_json) as LiveListingEnvelope;
      envelope.listing = RawListingSchema.parse(envelope.listing);
      // Older adapters could persist display text as the indexed raw body.
      // The indexed value alone does not establish acquisition provenance.
      // A disagreement also invalidates a previously saved AI result.
      if (source.source_type === 'KHMER24' &&
          persistedSourceEvidence(source.source_type, { ...envelope }, source.raw_text).uncertain) {
        invalidInputReason = UNCERTAIN_SOURCE_TEXT_REASON;
        pendingApplication = false;
        throw new Error(UNCERTAIN_SOURCE_TEXT_REASON);
      }
      parsingInput = false;
      if (source.raw_text !== null) envelope.listing.raw_text = source.raw_text;
      const result = savedResult !== null ? JSON.parse(savedResult) as LiveListingEnvelope : await this.process(source.source_type, envelope, (attempt) => {
        observedAttempt = true;
        pendingAttempts.push(attempt);
        persistAttempts();
      }, (retryAt) => {
        if (Number.isFinite(retryAt)) providerRetryAt = Math.max(providerRetryAt, retryAt);
      });
      clearInterval(leaseTimer);
      if (result) {
        // Never revive an expired claim, even if another worker has not yet
        // reclaimed it. Renew before the atomic application stage.
        renewClaim();
        // Valid but ambiguous results require review, rather than consuming quota forever.
        {
          if (result.classification === 'UNCLASSIFIED' || result.classification == null) {
            result.classification = 'UNCLASSIFIED';
            result.processingError = undefined;
            result.listing = { ...result.listing, review_status: 'pending', review_reason:
              !result.listing.review_reason || result.listing.review_reason === 'LLM extraction unavailable'
                ? 'AI extraction requires manual review' : result.listing.review_reason };
          }
          result.listing = { ...result.listing, raw_text: envelope.listing.raw_text, photos: envelope.listing.photos,
            ...(source.source_type === 'KHMER24' ? { source_title: envelope.listing.source_title,
              source_text_origin: envelope.listing.source_text_origin } : {}) };
          if (!pendingApplication) {
            persistAttempts();
            if (pendingAttempts.length) throw new Error('Saved listing attempt telemetry has not been persisted');
            processingRunId = sourceIngestionRepo.transaction(() => {
              const current = db.prepare(`SELECT content_hash, media_hash, raw_text, raw_payload_json, classification,
                  retry_input_revision AS input_revision
                FROM source_items WHERE id=?`).get(claimed.id) as (SavedSource & { classification: string | null }) | undefined;
              if (!current || current.input_revision !== claimed.input_revision || fingerprint(current) !== inputVersionHash ||
                  (current.classification !== null && current.classification !== 'UNCLASSIFIED')) {
                throw new Error('Saved source changed during extraction');
              }
              const runId = processingRunId ?? sourceIngestionRepo.createRun('REPARSE', claimed.source_registry_id);
              const saved = db.prepare(`UPDATE saved_listing_retries SET processing_run_id=?, pending_input_hash=?,
                pending_result_json=?, attempts=0 WHERE source_item_id=? AND claim_token=? AND terminal=0 AND next_attempt_at>?`)
                .run(runId, inputVersionHash, JSON.stringify(result), claimed.id, claimToken, Date.now());
              if (saved.changes !== 1) throw new Error('Saved listing retry claim expired');
              return runId;
            });
            pendingApplication = true;
          }
          const adapter = source.source_type === 'FACEBOOK_GROUP'
            ? new FacebookLiveAdapter(async function* () { yield result; })
            : new Khmer24LiveAdapter(async function* () { yield result; });
          const outcome = await ingestionService.ingestBatch({
            sourceType: adapter.sourceType,
            fetchNewItems: context => adapter.fetchNewItems(context),
            normalize: raw => adapter.normalize(raw),
          }, {
            runType: 'REPARSE', ingestionMethod,
            observedAt: source.last_seen_at, parserVersion: 'saved-listing-retry-v1',
            atomicDbStage: true,
            retrySourceVersion: { id: source.id, contentHash: source.content_hash, mediaHash: source.media_hash,
              payload: source.raw_payload_json, processingRunId, claimToken },
          });
          processingRunId = outcome.runId;
          ingestionFinished = true;
          if (outcome.errors.length) throw new Error(outcome.errors[0]?.message ?? 'Saved listing ingestion failed');
        }
      }
    } catch (error) {
      workFailed = true;
      if (parsingInput) invalidInputReason ??= INVALID_INPUT_REASON;
      console.warn(`Saved listing retry ${source.id} failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      clearInterval(leaseTimer);
      // Persist each attempt before another model can run. Retry transient write failures
      // once here, and use the same run for ingestion and its attempt history.
      persistAttempts();
      if (processingRunId !== undefined && !ingestionFinished && !pendingApplication) {
        try {
          sourceIngestionRepo.transaction(() => finishFailedRun(processingRunId!, claimed));
        } catch (error) {
          console.warn(`Saved listing retry ${claimed.id} run finalization failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const finishedAt = Date.now();
      const quotaOnly = !observedAttempt && !pendingApplication && !workFailed && providerRetryAt > 0;
      // A newly persisted extraction begins its own application retry sequence.
      const previousFailures = pendingApplication && savedResult === null ? 0 : source.attempts;
      const delay = Math.min(24 * 60 * 60_000, 5 * 60_000 * 2 ** Math.min(previousFailures, 8));
      const nextAttemptAt = quotaOnly
        ? (providerRetryAt > finishedAt ? providerRetryAt : finishedAt + 60_000)
        : Math.max(finishedAt + delay, providerRetryAt);
      const failedCycles = quotaOnly ? source.attempts : previousFailures + 1;
      sourceIngestionRepo.transaction(() => {
        const current = db.prepare(`SELECT content_hash, media_hash, raw_text, raw_payload_json
          FROM source_items WHERE id=?`).get(claimed.id) as SavedSource | undefined;
        const reason = !quotaOnly && pendingAttempts.length === 0 && current && fingerprint(current) === inputVersionHash
          ? invalidInputReason ?? (failedCycles >= MAX_FAILED_CYCLES ? RETRY_LIMIT_REASON : null)
          : null;
        const updated = db.prepare(`UPDATE saved_listing_retries SET attempts=?, next_attempt_at=?, claim_token=NULL, terminal=?
          , pending_input_hash=CASE WHEN ? THEN NULL ELSE pending_input_hash END
          , pending_result_json=CASE WHEN ? THEN NULL ELSE pending_result_json END
          WHERE source_item_id=? AND claim_token=? AND terminal=0 AND next_attempt_at>?
            AND input_revision=(SELECT retry_input_revision FROM source_items WHERE id=source_item_id)`)
          .run(failedCycles, nextAttemptAt, reason ? 1 : 0, Number(Boolean(invalidInputReason)), Number(Boolean(invalidInputReason)), claimed.id, claimToken, finishedAt);
        if (updated.changes === 1 && reason) recordTerminalFailure(claimed, processingRunId, reason);
      });
    }
    return true;
  }
}
