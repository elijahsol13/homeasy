import { DatabaseSync } from 'node:sqlite';
import { createContainer } from '../src/container';
import { runMigrations } from '../src/database/migrate';
import { ingestFacebookGroupListings } from '../src/modules/parser/facebook-ingestion';
import { SavedListingRetryWorker } from '../src/modules/parser/saved-listing-retry';
import { CanonicalShadowService } from '../src/modules/parser/canonical-dedupe';
import { Khmer24LiveAdapter, type LiveListingEnvelope } from '../src/modules/parser/live-source-adapters';
import { ingestKhmer24Listings } from '../src/modules/parser/khmer24-ingestion';
import { env } from '../src/config/env';
import * as khmer24Scraper from '../src/modules/parser/khmer24.scraper';
import * as extractor from '../src/modules/parser/extractor';
import { AiRouter } from '../src/modules/ai/router';
import { AiUnavailableError } from '../src/modules/ai/types';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import timers from 'node:timers';
import { collectWeeklySources, WeeklySourceReportService } from '../src/services/weekly-source-report.service';

const target = { name: 'Test group', url: 'https://www.facebook.com/groups/123' };
const raw = { source_url: 'https://www.facebook.com/groups/123/posts/456', raw_text: 'Apartment for rent $500',
  city: 'siem_reap', photos: [], review_status: 'pending' as const, review_reason: 'LLM extraction unavailable' };

function successful(envelope: LiveListingEnvelope): LiveListingEnvelope {
  return { ...envelope, classification: 'HOUSING_SUPPLY', listing: {
    ...envelope.listing, is_real_estate: true, review_status: 'approved', review_reason: undefined,
    price: 500, currency: 'USD', type: 'rent', category: 'apartment', title: 'Apartment for rent',
  } };
}

describe('Durable saved listing retries', () => {
  let db: DatabaseSync;
  let container: ReturnType<typeof createContainer>;
  beforeEach(async () => {
    db = new DatabaseSync(':memory:');
    runMigrations(db);
    container = createContainer({ db });
    const result = await ingestFacebookGroupListings(container, target, [raw]);
    expect(result.newSourceItems).toBe(1);
    expect(result.errors).toEqual([]);
  });
  afterEach(() => db.close());
  const state = () => db.prepare('SELECT classification, raw_text, last_seen_at, raw_payload_json FROM source_items').get();

  it('attributes deferred Khmer24 enrichment to the original acquisition without counting a retry as a new acquisition', async () => {
    const priorRole = env.HOMEASY_DEPLOYMENT_ROLE;
    env.HOMEASY_DEPLOYMENT_ROLE = 'vps';
    const acquisition = { runId: '2026-12-03T09:00', batchId: 'fixture-batch', acquiredAt: '2026-12-03T02:03:00.000Z' };
    const deadline = Date.parse('2026-12-06T13:00:00Z');
    const clock = jest.spyOn(Date, 'now').mockReturnValue(deadline - 1_000);
    try {
      const worker = new SavedListingRetryWorker(container, async (_source, envelope) => successful(envelope));
      await worker.runOne(); // Resolve the unrelated Facebook fixture first.
      const listing = { source_url: 'https://www.khmer24.com/en/property/deferred-adid-89123459',
        title: 'Apartment Wat Bo', raw_text: 'Apartment Wat Bo for rent $500/month',
        city: 'siem_reap' as const, photos: [] };
      expect((await ingestKhmer24Listings(container, [listing], false, acquisition)).errors).toEqual([]);
      const observations = () => db.prepare(`SELECT id,acquisition_run_key,observed_at_ms,input_revision,
        resolved_input_revision,classification FROM source_acquisition_observations ORDER BY id`).all();
      const before = observations();
      expect(before).toEqual([expect.objectContaining({ acquisition_run_key: acquisition.runId,
        observed_at_ms: Date.parse(acquisition.acquiredAt), classification: 'UNCLASSIFIED', resolved_input_revision: null })]);
      const historical = collectWeeklySources(db, deadline);
      expect(historical.khmer24).toMatchObject({ observations: 1, unclassified: 1, boundObservations: 0 });
      clock.mockReturnValue(deadline + 1_000);
      expect(await worker.runOne()).toBe(true);
      expect(observations()).toEqual([{ ...before[0], classification: 'HOUSING_SUPPLY',
        resolved_input_revision: expect.any(Number) }]);
      expect(db.prepare(`SELECT b.entity_type,b.created_in_run FROM source_acquisition_bindings b
        JOIN source_acquisition_observations o ON o.id=b.observation_id ORDER BY b.entity_type`).all())
        .toEqual([{ entity_type: 'listing', created_in_run: 1 }, { entity_type: 'property', created_in_run: 1 }]);
      expect(collectWeeklySources(db, deadline)).toEqual(historical);
      const following = collectWeeklySources(db, deadline + 7 * 86_400_000);
      expect(following.khmer24.observations).toBe(0);
      expect(following.lateResolutions).toEqual([{ method: 'KHMER24_SCRAPER', classification: 'HOUSING_SUPPLY', count: 1 }]);
      expect(following.lateCreations).toEqual([
        { method: 'KHMER24_SCRAPER', type: 'listing', created: 1 },
        { method: 'KHMER24_SCRAPER', type: 'property', created: 1 },
      ]);
      expect((await ingestKhmer24Listings(container, [listing], false, acquisition)).errors).toEqual([]);
      expect(observations()).toHaveLength(1);
      expect(await worker.runOne()).toBe(false);
    } finally {
      clock.mockRestore();
      env.HOMEASY_DEPLOYMENT_ROLE = priorRole;
    }
  });

  it('preserves attribution across report retention while the exact saved input is still retryable', async () => {
    const priorRole = env.HOMEASY_DEPLOYMENT_ROLE;
    env.HOMEASY_DEPLOYMENT_ROLE = 'vps';
    const deadline = Date.parse('2026-12-06T13:00:00Z');
    const old = deadline - 91 * 86_400_000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(old);
    try {
      const worker = new SavedListingRetryWorker(container, async (_source, envelope) => successful(envelope));
      await worker.runOne();
      const listing = { source_url: 'https://www.khmer24.com/en/property/deferred-adid-89123461',
        title: 'Apartment Wat Bo', raw_text: 'Apartment Wat Bo for rent $500/month', city: 'siem_reap' as const, photos: [] };
      const acquisition = { runId: 'old-fixture', batchId: 'old-batch', acquiredAt: new Date(old).toISOString() };
      expect((await ingestKhmer24Listings(container, [listing], false, acquisition)).errors).toEqual([]);
      const reportService = new WeeklySourceReportService(db, [], async () => ({ status: 'sent' }), () => 'Report');
      clock.mockReturnValue(deadline - 1000);
      await reportService.tick(deadline - 1000);
      expect(db.prepare('SELECT classification FROM source_acquisition_observations').all())
        .toEqual([{ classification: 'UNCLASSIFIED' }]);
      expect(await worker.runOne()).toBe(true);
      const report = collectWeeklySources(db, deadline);
      expect(report.khmer24.observations).toBe(0);
      expect(report.lateResolutions).toEqual([{ method: 'KHMER24_SCRAPER', classification: 'HOUSING_SUPPLY', count: 1 }]);
      expect(report.lateCreations).toEqual([
        { method: 'KHMER24_SCRAPER', type: 'listing', created: 1 },
        { method: 'KHMER24_SCRAPER', type: 'property', created: 1 },
      ]);
      await reportService.tick(deadline + 91 * 86_400_000);
      expect(db.prepare('SELECT COUNT(*) AS n FROM source_acquisition_observations').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM source_acquisition_bindings').get()).toEqual({ n: 0 });
    } finally {
      clock.mockRestore();
      env.HOMEASY_DEPLOYMENT_ROLE = priorRole;
    }
  });

  it('prunes expired attribution for superseded, malformed and terminal inputs while retaining deferred work', async () => {
    const priorRole = env.HOMEASY_DEPLOYMENT_ROLE;
    env.HOMEASY_DEPLOYMENT_ROLE = 'vps';
    const deadline = Date.parse('2026-12-06T13:00:00Z');
    const old = deadline - 91 * 86_400_000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(old);
    try {
      const cases = ['terminal', 'superseded', 'malformed', 'deferred', 'obsolete-terminal'];
      const listings = cases.map((name, index) => ({
        source_url: `https://www.khmer24.com/en/property/${name}-adid-${89123500 + index}`,
        title: `Apartment ${name}`, raw_text: `Apartment ${name} for rent $500/month`,
        city: 'siem_reap' as const, photos: [],
      }));
      for (const [index, listing] of listings.entries()) {
        const key = cases[index];
        expect((await ingestKhmer24Listings(container, [listing], false, {
          runId: key, batchId: key, acquiredAt: new Date(old).toISOString(),
        })).errors).toEqual([]);
      }
      const retry = db.prepare(`INSERT INTO saved_listing_retries
        (source_item_id,content_hash,media_hash,input_revision,attempts,next_attempt_at,terminal)
        SELECT id,content_hash,media_hash,retry_input_revision,?, ?, ? FROM source_items WHERE external_id=?`);
      retry.run(8, deadline, 1, '89123500');
      retry.run(2, deadline + 86_400_000, 0, '89123503');
      retry.run(8, deadline, 1, '89123504');
      const change = db.prepare('UPDATE source_items SET raw_text=raw_text||? WHERE external_id=?');
      change.run(' corrected', '89123501');
      change.run(' corrected', '89123504');
      db.prepare("UPDATE source_items SET raw_payload_json='invalid JSON' WHERE external_id='89123502'").run();
      // Model a retained observation of the current invalid input and another
      // of the new input that superseded the terminal claim.
      db.prepare(`UPDATE source_acquisition_observations SET input_revision=(
        SELECT retry_input_revision FROM source_items WHERE id=source_item_id)
        WHERE acquisition_run_key IN ('malformed','obsolete-terminal')`).run();
      clock.mockReturnValue(deadline);
      const service = new WeeklySourceReportService(db, [], async () => ({ status: 'sent' }), () => 'Report');
      await service.tick(deadline);
      await service.tick(deadline + 1000);
      expect(db.prepare('SELECT acquisition_run_key FROM source_acquisition_observations ORDER BY id').all())
        .toEqual([{ acquisition_run_key: 'deferred' }, { acquisition_run_key: 'obsolete-terminal' }]);
    } finally {
      clock.mockRestore();
      env.HOMEASY_DEPLOYMENT_ROLE = priorRole;
    }
  });

  it('rolls back a scheduled Khmer24 acquisition when its DB reconciliation is interrupted', async () => {
    const priorRole = env.HOMEASY_DEPLOYMENT_ROLE;
    env.HOMEASY_DEPLOYMENT_ROLE = 'vps';
    const acquisition = { runId: '2026-12-03T13:00', batchId: 'fixture-interrupted', acquiredAt: '2026-12-03T06:03:00.000Z' };
    const listing = { source_url: 'https://www.khmer24.com/en/property/interrupted-adid-89123460',
      title: 'Apartment Wat Bo', raw_text: 'Apartment Wat Bo for rent $450/month', city: 'siem_reap' as const, photos: [] };
    const failOnce = jest.spyOn(CanonicalShadowService.prototype, 'reconcileSourceItemsScoped')
      .mockImplementationOnce(() => { throw new Error('simulated acquisition interruption'); });
    try {
      await expect(ingestKhmer24Listings(container, [listing], false, acquisition)).rejects.toThrow('simulated acquisition interruption');
      expect(db.prepare("SELECT COUNT(*) AS n FROM source_items WHERE external_id='89123460'").get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM source_acquisition_observations').get()).toEqual({ n: 0 });
      expect((await ingestKhmer24Listings(container, [listing], false, acquisition)).errors).toEqual([]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM source_acquisition_observations').get()).toEqual({ n: 1 });
    } finally {
      failOnce.mockRestore();
      env.HOMEASY_DEPLOYMENT_ROLE = priorRole;
    }
  });

  it('preserves same-URL Khmer24 versions in VPS discovery and rejects a delayed extraction for a superseded version', async () => {
    const priorRole = env.HOMEASY_DEPLOYMENT_ROLE;
    env.HOMEASY_DEPLOYMENT_ROLE = 'vps';
    const enrich = jest.spyOn(khmer24Scraper, 'enrichListingsWithLLM')
      .mockRejectedValue(new Error('VPS discovery must not invoke inline enrichment'));
    const first = {
      source_url: 'https://www.khmer24.com/en/property/versioned-adid-89123457',
      title: 'Apartment for rent $410', raw_text: 'Apartment for rent $410/month',
      city: 'siem_reap' as const, photos: [],
    };
    const second = { ...first, title: 'Apartment for rent $420', raw_text: 'Apartment for rent $420/month' };
    const third = { ...first, title: 'Apartment for rent $430', raw_text: 'Apartment for rent $430/month' };
    const current = () => db.prepare(`SELECT id, classification, raw_text, raw_payload_json, retry_input_revision
      FROM source_items WHERE external_id='89123457'`).get()!;
    const versions = () => db.prepare(`SELECT v.raw_text, v.raw_payload_json FROM source_item_versions v
      JOIN source_items s ON s.id=v.source_item_id WHERE s.external_id='89123457' ORDER BY v.id`).all();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let oldWork: Promise<boolean> | undefined;
    try {
      await new SavedListingRetryWorker(container, async (_source, envelope) => successful(envelope)).runOne();
      const discovery = await ingestKhmer24Listings(container, [first, second]);
      expect(discovery.errors).toEqual([]);
      expect(discovery).toMatchObject({ newSourceItems: 1, updatedSourceItems: 1, newVersions: 2 });
      expect(current()).toMatchObject({ classification: 'UNCLASSIFIED', raw_text: second.raw_text });
      expect(versions().map(version => ({ rawText: version.raw_text,
        title: JSON.parse(String(version.raw_payload_json)).listing.title }))).toEqual([
        { rawText: first.raw_text, title: first.title }, { rawText: second.raw_text, title: second.title },
      ]);

      const revision = current().retry_input_revision;
      expect(await ingestKhmer24Listings(container, [second])).toMatchObject({ newVersions: 0, unchangedSourceItems: 1 });
      expect(current().retry_input_revision).toBe(revision);
      const delayed = jest.fn(async (_source, envelope: LiveListingEnvelope) => {
        expect(envelope.listing.raw_text).toBe(second.raw_text);
        await held;
        const extracted = successful(envelope);
        return { ...extracted, listing: { ...extracted.listing, price: 420 } };
      });
      oldWork = new SavedListingRetryWorker(container, delayed).runOne();
      expect(delayed).toHaveBeenCalledTimes(1);
      expect((await ingestKhmer24Listings(container, [third])).errors).toEqual([]);
      const latest = jest.fn(async (_source, envelope: LiveListingEnvelope) => {
        expect(envelope.listing.raw_text).toBe(third.raw_text);
        const extracted = successful(envelope);
        return { ...extracted, listing: { ...extracted.listing, price: 430 } };
      });
      expect(await new SavedListingRetryWorker(container, latest).runOne()).toBe(true);
      expect(latest).toHaveBeenCalledTimes(1);
      const recovered = current();
      expect(recovered).toMatchObject({ classification: 'HOUSING_SUPPLY', raw_text: third.raw_text });
      expect(JSON.parse(String(recovered.raw_payload_json)).listing.price).toBe(430);
      release();
      expect(await oldWork).toBe(true);
      expect(current()).toEqual(recovered);
      expect(versions().map(version => version.raw_text)).toEqual([first.raw_text, second.raw_text, third.raw_text]);
      expect(enrich).not.toHaveBeenCalled();
    } finally {
      release();
      await oldWork;
      enrich.mockRestore();
      env.HOMEASY_DEPLOYMENT_ROLE = priorRole;
    }
  });

  it('persists quota-only retry deadlines through Facebook and Khmer24 without creating provider attempts', async () => {
    const priorRole = env.HOMEASY_DEPLOYMENT_ROLE;
    env.HOMEASY_DEPLOYMENT_ROLE = 'vps';
    const retryAt = Date.now() + 12 * 60 * 60_000;
    const inference = jest.spyOn(AiRouter.prototype, 'generateJson')
      .mockRejectedValue(new AiUnavailableError('Daily quota exhausted', retryAt));
    try {
      expect((await ingestKhmer24Listings(container, [{
        source_url: 'https://www.khmer24.com/en/property/test-adid-12345678',
        title: 'Apartment for rent $500', city: 'siem_reap', photos: [],
      }])).errors).toEqual([]);
      const before = db.prepare('SELECT classification, raw_text, last_seen_at, raw_payload_json FROM source_items ORDER BY id').all();
      const worker = new SavedListingRetryWorker(container);
      expect(await worker.runOne()).toBe(true);
      expect(await worker.runOne()).toBe(true);
      expect(db.prepare('SELECT next_attempt_at, terminal FROM saved_listing_retries ORDER BY source_item_id').all()).toEqual([
        { next_attempt_at: retryAt, terminal: 0 }, { next_attempt_at: retryAt, terminal: 0 },
      ]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM ai_processing_results').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT classification, raw_text, last_seen_at, raw_payload_json FROM source_items ORDER BY id').all()).toEqual(before);
      const restarted = new SavedListingRetryWorker(container);
      expect(await restarted.runOne(retryAt - 1)).toBe(false);
      expect(inference).toHaveBeenCalledTimes(2);
      expect(await restarted.runOne(retryAt)).toBe(true);
      expect(inference).toHaveBeenCalledTimes(3);
    } finally {
      inference.mockRestore();
      env.HOMEASY_DEPLOYMENT_ROLE = priorRole;
    }
  });

  it('does not increase failure backoff on repeated quota-only deferrals for either source', async () => {
    const priorRole = env.HOMEASY_DEPLOYMENT_ROLE;
    env.HOMEASY_DEPLOYMENT_ROLE = 'vps';
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const inference = jest.spyOn(AiRouter.prototype, 'generateJson').mockImplementation(async () => {
      throw new AiUnavailableError('Quota exhausted', now + 60_000);
    });
    try {
      expect((await ingestKhmer24Listings(container, [{
        source_url: 'https://www.khmer24.com/en/property/test-adid-12345678',
        title: 'Apartment for rent $500', city: 'siem_reap', photos: [],
      }])).errors).toEqual([]);
      for (let cycle = 0; cycle < 4; cycle++) {
        const worker = new SavedListingRetryWorker(container);
        expect(await worker.runOne()).toBe(true);
        expect(await worker.runOne()).toBe(true);
        expect(db.prepare('SELECT attempts, next_attempt_at FROM saved_listing_retries ORDER BY source_item_id').all()).toEqual([
          { attempts: 0, next_attempt_at: now + 60_000 }, { attempts: 0, next_attempt_at: now + 60_000 },
        ]);
        expect(await worker.runOne()).toBe(false);
        now += 60_000;
      }
      expect(inference).toHaveBeenCalledTimes(8);
      expect(db.prepare('SELECT COUNT(*) AS n FROM ai_processing_results').get()).toEqual({ n: 0 });
      inference.mockImplementation(async ({ onAttempt }) => {
        onAttempt?.({ provider: 'groq', model: 'test-qwen', success: false, schemaValid: false,
          startedAt: new Date(now).toISOString(), latencyMs: 10, failureReason: 'HTTP 503',
          callId: `failure-${inference.mock.calls.length}`, attemptIndex: 0, fallbackDepth: 0 });
        throw new AiUnavailableError('Provider unavailable', now + 60_000);
      });
      const worker = new SavedListingRetryWorker(container);
      expect(await worker.runOne()).toBe(true);
      expect(await worker.runOne()).toBe(true);
      expect(db.prepare('SELECT attempts, next_attempt_at FROM saved_listing_retries ORDER BY source_item_id').all()).toEqual([
        { attempts: 1, next_attempt_at: now + 5 * 60_000 }, { attempts: 1, next_attempt_at: now + 5 * 60_000 },
      ]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM ai_processing_results').get()).toEqual({ n: 2 });
    } finally {
      inference.mockRestore();
      clock.mockRestore();
      env.HOMEASY_DEPLOYMENT_ROLE = priorRole;
    }
  });

  it('records actual failed provider attempts for a saved Facebook source even when extraction returns null', async () => {
    const before = state();
    const inference = jest.spyOn(AiRouter.prototype, 'generateJson').mockImplementation(async ({ onAttempt }) => {
      onAttempt?.({ provider: 'groq', model: 'test-qwen', success: false, schemaValid: false,
        startedAt: new Date().toISOString(), latencyMs: 10, failureReason: 'HTTP 503',
        callId: 'test-facebook-call', attemptIndex: 0, fallbackDepth: 0 });
      throw new Error('simulated provider outage');
    });
    try {
      expect(await new SavedListingRetryWorker(container).runOne()).toBe(true);
      expect(state()).toEqual(before);
      expect(inference).toHaveBeenCalledTimes(1);
      expect(db.prepare(`SELECT a.source_item_id, a.stage, a.provider, a.model, a.call_id, a.attempt_index,
        a.fallback_depth, a.success, a.error_code, r.status FROM ai_processing_results a
        JOIN processing_runs r ON r.id=a.processing_run_id`).all()).toEqual([
        { source_item_id: 1, stage: 'SUPPLY_EXTRACTION', provider: 'groq', model: 'test-qwen',
          call_id: 'test-facebook-call', attempt_index: 0, fallback_depth: 0, success: 0, error_code: 'HTTP_503', status: 'failed' },
      ]);
    } finally { inference.mockRestore(); }
  });

  it('persists failed and successful fallback attempts through both real saved-source extraction wrappers', async () => {
    const priorRole = env.HOMEASY_DEPLOYMENT_ROLE;
    env.HOMEASY_DEPLOYMENT_ROLE = 'vps';
    const inference = jest.spyOn(AiRouter.prototype, 'generateJson').mockImplementation(async ({ onAttempt, userPrompt, validate }) => {
      const input = JSON.parse(userPrompt)[0] as { id: string };
      const callId = `test-fallback-${inference.mock.calls.length}`;
      const startedAt = new Date().toISOString();
      onAttempt?.({ provider: 'groq', model: 'test-qwen', success: false, schemaValid: false,
        startedAt, latencyMs: 10, failureReason: 'HTTP 503', callId, attemptIndex: 0, fallbackDepth: 0 });
      const data = { items: [{ id: input.id, result: {
        is_supported_listing: true, rejection_reason: null,
        title_en: 'Apartment for Rent', description_en: 'Apartment for rent, $500.',
        price: 500, currency: 'USD', category: 'apartment', property_type: null,
        bedrooms: null, bathrooms: null, city: null, sangkat: null,
        explicit_location: null, landmarks: [], marketing_landmarks: [],
        min_lease_months: null, lease_term_text: null,
        deposit_amount: null, deposit_months: null, has_pool: null,
        electricity_type: null, electricity_rate: null, water_type: null,
        water_rate: null, cleaning: null, restrictions: [], pet_friendly: null,
        discovered_amenities: [],
      } }] };
      if (validate?.(data as never) !== true) throw new Error('Invalid synthetic test response');
      onAttempt?.({ provider: 'gemini', model: 'test-lite', success: true, schemaValid: true,
        startedAt, latencyMs: 15, callId, attemptIndex: 1, fallbackDepth: 1 });
      return { data: data as never, metrics: [], providerName: 'gemini', model: 'test-lite', fallbackDepth: 1 };
    });
    try {
      const listing = { source_url: 'https://www.khmer24.com/en/property/test-adid-12345678',
        title: 'Apartment for rent $500', city: 'siem_reap', photos: [] };
      expect((await ingestKhmer24Listings(container, [listing])).errors).toEqual([]);
      const worker = new SavedListingRetryWorker(container);
      expect(await worker.runOne()).toBe(true);
      expect(await worker.runOne()).toBe(true);
      expect(inference).toHaveBeenCalledTimes(2);
      expect(db.prepare('SELECT source_type, classification FROM source_items ORDER BY id').all()).toEqual([
        { source_type: 'FACEBOOK_GROUP', classification: 'HOUSING_SUPPLY' },
        { source_type: 'KHMER24', classification: 'HOUSING_SUPPLY' },
      ]);
      const attempts = db.prepare(`SELECT s.source_type, a.provider, a.success, a.error_code, a.attempt_index,
        a.fallback_depth, a.call_id, a.input_version_hash, a.prompt_version, r.status FROM ai_processing_results a
        JOIN source_items s ON s.id=a.source_item_id JOIN processing_runs r ON r.id=a.processing_run_id
        ORDER BY s.id, a.attempt_index`).all();
      expect(attempts).toHaveLength(4);
      for (const [offset, sourceType] of [[0, 'FACEBOOK_GROUP'], [2, 'KHMER24']] as const) {
        const pair = attempts.slice(offset, offset + 2);
        expect(pair).toEqual([
          expect.objectContaining({ source_type: sourceType, provider: 'groq', success: 0, error_code: 'HTTP_503', attempt_index: 0, fallback_depth: 0, status: 'completed' }),
          expect.objectContaining({ source_type: sourceType, provider: 'gemini', success: 1, error_code: null, attempt_index: 1, fallback_depth: 1, status: 'completed' }),
        ]);
        expect(pair[0]?.call_id).toBe(pair[1]?.call_id);
        expect(pair[0]?.input_version_hash).toMatch(/^[a-f0-9]{64}$/);
        expect(pair[0]?.input_version_hash).toBe(pair[1]?.input_version_hash);
        expect(pair[0]?.prompt_version).toBe(pair[1]?.prompt_version);
      }
      expect(attempts[0]?.call_id).not.toBe(attempts[2]?.call_id);
      expect(attempts[0]?.prompt_version).not.toBe(attempts[2]?.prompt_version);
      expect(db.prepare("SELECT COUNT(*) AS n FROM processing_runs WHERE run_type='REPARSE'").get()).toEqual({ n: 2 });
    } finally {
      env.HOMEASY_DEPLOYMENT_ROLE = priorRole;
      inference.mockRestore();
    }
  });

  it('attributes stale retry attempts to their original input and deduplicates repeated attempt events', async () => {
    const original = db.prepare('SELECT content_hash, media_hash, raw_text, raw_payload_json FROM source_items').get()!;
    const fingerprint = (source: typeof original) => createHash('sha256').update(JSON.stringify([
      source.content_hash, source.media_hash, source.raw_text, source.raw_payload_json,
    ])).digest('hex');
    const attempt = { stage: 'SUPPLY_EXTRACTION' as const, provider: 'gemini', model: 'test-lite',
      callId: 'test-stale-call', attemptIndex: 0, fallbackDepth: 1, promptVersion: 'test-prompt', success: true, latencyMs: 4 };
    let persistedDuringExtraction: unknown;
    const worker = new SavedListingRetryWorker(container, async (_source, envelope, observe?: (event: typeof attempt) => void) => {
      await ingestFacebookGroupListings(container, target, [{ ...raw, raw_text: 'Changed offer $650' }]);
      observe?.(attempt);
      observe?.(attempt);
      persistedDuringExtraction = db.prepare('SELECT call_id, success FROM ai_processing_results').all();
      return successful(envelope);
    });
    expect(await worker.runOne()).toBe(true);
    expect(persistedDuringExtraction).toEqual([{ call_id: 'test-stale-call', success: 1 }]);
    expect(state()).toMatchObject({ classification: 'UNCLASSIFIED', raw_text: 'Changed offer $650' });
    expect(db.prepare('SELECT call_id, success FROM ai_processing_results').all()).toEqual([{ call_id: 'test-stale-call', success: 1 }]);
    const current = db.prepare('SELECT content_hash, media_hash, raw_text, raw_payload_json FROM source_items').get()!;
    expect(fingerprint(current)).not.toBe(fingerprint(original));
    expect(db.prepare('SELECT input_version_hash FROM ai_processing_results').get()).toEqual({ input_version_hash: fingerprint(original) });
    expect(db.prepare("SELECT status FROM processing_runs WHERE run_type='REPARSE'").all()).toEqual([{ status: 'failed' }]);
  });

  it('defers after outage, survives worker restart, and recovers without refreshing source freshness', async () => {
    const before = state();
    const fail = jest.fn(async () => null);
    expect(await new SavedListingRetryWorker(container, fail).runOne()).toBe(true);
    expect(state()).toEqual(before);
    const recover = jest.fn(async (_source, envelope: LiveListingEnvelope) => successful(envelope));
    const restarted = new SavedListingRetryWorker(container, recover);
    expect(await restarted.runOne()).toBe(false);
    const due = db.prepare('SELECT next_attempt_at FROM saved_listing_retries').get() as { next_attempt_at: number };
    expect(await restarted.runOne(due.next_attempt_at + 1)).toBe(true);
    expect(state()).toMatchObject({ classification: 'HOUSING_SUPPLY', raw_text: raw.raw_text, last_seen_at: before?.last_seen_at });
    expect(recover).toHaveBeenCalledTimes(1);
    expect(await restarted.runOne(due.next_attempt_at + 1)).toBe(false);
  });

  it('does not overwrite newer source content while inference is in flight', async () => {
    const worker = new SavedListingRetryWorker(container, async (_source, envelope) => {
      await ingestFacebookGroupListings(container, target, [{ ...raw, raw_text: 'Changed offer $650' }]);
      return successful(envelope);
    });
    expect(await worker.runOne()).toBe(true);
    expect(state()).toMatchObject({ classification: 'UNCLASSIFIED', raw_text: 'Changed offer $650' });
    const recovery = new SavedListingRetryWorker(container, async (_source, envelope) => successful(envelope));
    expect(await recovery.runOne()).toBe(true);
    expect(state()).toMatchObject({ classification: 'HOUSING_SUPPLY', raw_text: 'Changed offer $650' });
  });

  it('recovers a saved extraction after canonical reconciliation fails without requesting AI again', async () => {
    const before = state();
    const process = jest.fn(async (_source, envelope: LiveListingEnvelope) => successful(envelope));
    const failure = jest.spyOn(container.sourceIngestionRepo, 'hasCurrentCanonicalBinding')
      .mockImplementationOnce(() => { throw new Error('simulated failure after source upsert'); });
    expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(true);
    failure.mockRestore();
    expect(state()).toEqual(before);
    const due = db.prepare('SELECT next_attempt_at FROM saved_listing_retries').get() as { next_attempt_at: number };
    expect(await new SavedListingRetryWorker(container, process).runOne(due.next_attempt_at + 1)).toBe(true);
    expect(process).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ classification: 'HOUSING_SUPPLY', last_seen_at: before?.last_seen_at });
    expect(db.prepare('SELECT terminal FROM saved_listing_retries').get()).toEqual({ terminal: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM canonical_listing_source_occurrences WHERE is_current=1').get()).toEqual({ n: 1 });
  });

  it('retains valid extraction and attempt evidence across a persistent telemetry write failure', async () => {
    const process = jest.fn(async (_source, envelope: LiveListingEnvelope, observe: Parameters<NonNullable<ConstructorParameters<typeof SavedListingRetryWorker>[1]>>[2]) => {
      observe({ stage: 'SUPPLY_EXTRACTION', provider: 'groq', model: 'test-qwen',
        callId: 'telemetry-failure', attemptIndex: 0, fallbackDepth: 0, promptVersion: 'test-prompt', success: true, latencyMs: 10 });
      return successful(envelope);
    });
    const failure = jest.spyOn(container.sourceIngestionRepo, 'recordAiResult')
      .mockImplementation(() => { throw new Error('simulated persistent telemetry failure'); });
    try {
      expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(true);
      expect(db.prepare('SELECT call_id FROM saved_listing_retry_attempt_journal').all())
        .toEqual([{ call_id: 'telemetry-failure' }]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM ai_processing_results').get()).toEqual({ n: 0 });
      // A continuing journal replay failure must not consume more quota.
      expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(false);
      expect(process).toHaveBeenCalledTimes(1);
      expect(db.prepare('SELECT COUNT(*) AS n FROM saved_listing_retry_attempt_journal').get()).toEqual({ n: 1 });
    } finally { failure.mockRestore(); }
    const due = db.prepare('SELECT next_attempt_at FROM saved_listing_retries').get() as { next_attempt_at: number };
    await new SavedListingRetryWorker(container, process).runOne(due.next_attempt_at + 1);
    expect(process).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ classification: 'HOUSING_SUPPLY' });
    expect(db.prepare('SELECT call_id, success FROM ai_processing_results').all()).toEqual([
      { call_id: 'telemetry-failure', success: 1 },
    ]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM saved_listing_retry_attempt_journal').get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT status FROM processing_runs WHERE run_type='REPARSE'").all()).toEqual([{ status: 'completed' }]);
  });

  it('replays journaled failed attempts exactly once even if the source becomes ineligible', async () => {
    const before = state();
    const failure = jest.spyOn(container.sourceIngestionRepo, 'recordAiResult')
      .mockImplementation(() => { throw new Error('simulated persistent telemetry failure'); });
    const process = jest.fn(async (_source, _envelope, observe: Parameters<NonNullable<ConstructorParameters<typeof SavedListingRetryWorker>[1]>>[2]) => {
      const attempt = { stage: 'SUPPLY_EXTRACTION' as const, provider: 'groq', model: 'test-qwen',
        callId: 'journal-failed-call', attemptIndex: 0, fallbackDepth: 0, promptVersion: 'test-prompt',
        success: false, errorCode: 'HTTP_503', latencyMs: 10 };
      observe(attempt);
      observe(attempt);
      return null;
    });
    try {
      expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(true);
      expect(state()).toEqual(before);
      expect(db.prepare('SELECT COUNT(*) AS n FROM saved_listing_retry_attempt_journal').get()).toEqual({ n: 1 });
      expect(db.prepare('SELECT attempts FROM saved_listing_retries').get()).toEqual({ attempts: 1 });
      db.prepare("UPDATE source_items SET classification='IRRELEVANT'").run();
    } finally { failure.mockRestore(); }
    expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(false);
    expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(false);
    expect(process).toHaveBeenCalledTimes(1);
    expect(db.prepare(`SELECT a.call_id, a.success, a.error_code, r.status FROM ai_processing_results a
      JOIN processing_runs r ON r.id=a.processing_run_id`).all()).toEqual([
      { call_id: 'journal-failed-call', success: 0, error_code: 'HTTP_503', status: 'failed' },
    ]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM saved_listing_retry_attempt_journal').get()).toEqual({ n: 0 });
  });

  it('finalizes an abandoned processing run after the source is independently classified', async () => {
    const runId = container.sourceIngestionRepo.createRun('REPARSE', 1);
    const now = Date.now();
    db.prepare(`INSERT INTO saved_listing_retries (source_item_id,content_hash,media_hash,attempts,
      next_attempt_at,terminal,claim_token,processing_run_id)
      SELECT id,content_hash,media_hash,1,?,0,'abandoned',? FROM source_items`).run(now - 1, runId);
    db.prepare("UPDATE source_items SET classification='IRRELEVANT'").run();
    const process = jest.fn(async () => null);
    expect(await new SavedListingRetryWorker(container, process).runOne(now)).toBe(false);
    expect(process).not.toHaveBeenCalled();
    expect(db.prepare('SELECT status FROM processing_runs WHERE id=?').get(runId)).toEqual({ status: 'failed' });
    expect(db.prepare('SELECT claim_token, processing_run_id, pending_result_json FROM saved_listing_retries').get())
      .toEqual({ claim_token: null, processing_run_id: null, pending_result_json: null });
  });

  it('rejects an expired claim before another worker has reclaimed it', async () => {
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const before = state();
    const worker = new SavedListingRetryWorker(container, async (_source, envelope) => {
      now += 16 * 60_000;
      return successful(envelope);
    });
    try {
      expect(await worker.runOne()).toBe(true);
      expect(state()).toEqual(before);
      expect(db.prepare('SELECT COUNT(*) AS n FROM canonical_listing_source_occurrences').get()).toEqual({ n: 0 });
      const recovery = new SavedListingRetryWorker(container, async (_source, envelope) => successful(envelope));
      expect(await recovery.runOne()).toBe(true);
      expect(state()).toMatchObject({ classification: 'HOUSING_SUPPLY', last_seen_at: before?.last_seen_at });
    } finally { clock.mockRestore(); }
  });

  it('accounts for an interrupted provider failure once when reclaiming an expired lease', async () => {
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const source = db.prepare('SELECT id, source_registry_id, content_hash, media_hash, raw_text, raw_payload_json FROM source_items').get()!;
    const inputVersionHash = createHash('sha256').update(JSON.stringify([
      source.content_hash, source.media_hash, source.raw_text, source.raw_payload_json,
    ])).digest('hex');
    const runId = container.sourceIngestionRepo.createRun('REPARSE', Number(source.source_registry_id));
    container.sourceIngestionRepo.recordAiResult(runId, {
      sourceItemId: Number(source.id), stage: 'SUPPLY_EXTRACTION', provider: 'gemini', model: 'test-lite',
      callId: 'interrupted-failure', attemptIndex: 0, success: false, inputVersionHash,
    });
    db.prepare(`INSERT INTO saved_listing_retries
      (source_item_id,content_hash,media_hash,attempts,next_attempt_at,terminal,claim_token,processing_run_id)
      VALUES (?,?,?,0,?,0,?,?)`).run(source.id, source.content_hash, source.media_hash, now - 1, 'interrupted', runId);
    try {
      const worker = new SavedListingRetryWorker(container, async (_source, _envelope, observe) => {
        observe({ stage: 'SUPPLY_EXTRACTION', provider: 'gemini', model: 'test-lite',
          callId: 'next-failure', attemptIndex: 0, fallbackDepth: 0, promptVersion: 'test-prompt', success: false, latencyMs: 1 });
        return null;
      });
      expect(await worker.runOne()).toBe(true);
      expect(db.prepare('SELECT attempts,next_attempt_at FROM saved_listing_retries').get())
        .toEqual({ attempts: 2, next_attempt_at: now + 10 * 60_000 });
      now += 10 * 60_000;
      const quotaOnly = new SavedListingRetryWorker(container, async (_source, _envelope, _observe, defer) => {
        defer(now + 60_000);
        return null;
      });
      expect(await quotaOnly.runOne()).toBe(true);
      expect(db.prepare('SELECT attempts,next_attempt_at FROM saved_listing_retries').get())
        .toEqual({ attempts: 2, next_attempt_at: now + 60_000 });
    } finally { clock.mockRestore(); }
  });

  it('accounts for a first provider failure arriving after expiration but before reclaim', async () => {
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const fail = new SavedListingRetryWorker(container, async (_source, _envelope, observe) => {
      now += 16 * 60_000;
      observe({ stage: 'SUPPLY_EXTRACTION', provider: 'gemini', model: 'test-lite',
        callId: 'late-first-failure', attemptIndex: 0, fallbackDepth: 0, promptVersion: 'test-prompt', success: false, latencyMs: 1 });
      return null;
    });
    try {
      expect(await fail.runOne()).toBe(true);
      const next = new SavedListingRetryWorker(container, async (_source, _envelope, observe) => {
        observe({ stage: 'SUPPLY_EXTRACTION', provider: 'gemini', model: 'test-lite',
          callId: 'next-after-late', attemptIndex: 0, fallbackDepth: 0, promptVersion: 'test-prompt', success: false, latencyMs: 1 });
        return null;
      });
      expect(await next.runOne()).toBe(true);
      expect(db.prepare('SELECT attempts,next_attempt_at FROM saved_listing_retries').get())
        .toEqual({ attempts: 2, next_attempt_at: now + 10 * 60_000 });
      expect(db.prepare("SELECT status FROM processing_runs WHERE run_type='REPARSE' ORDER BY id").all())
        .toEqual([{ status: 'failed' }, { status: 'failed' }]);
    } finally { clock.mockRestore(); }
  });

  it('replays a late journal entry before reclaiming across two SQLite connections', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'homeasy-retry-journal-race-'));
    const path = join(directory, 'fixture.sqlite');
    const oldDb = new DatabaseSync(path);
    const recoveryDb = new DatabaseSync(path);
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let first: Promise<boolean> | undefined;
    try {
      runMigrations(oldDb);
      const oldContainer = createContainer({ db: oldDb });
      const recoveryContainer = createContainer({ db: recoveryDb });
      expect((await ingestFacebookGroupListings(oldContainer, target, [raw])).errors).toEqual([]);
      let observeLate!: () => void;
      const old = new SavedListingRetryWorker(oldContainer, async (_source, _envelope, observe) => {
        observeLate = () => observe({ stage: 'SUPPLY_EXTRACTION', provider: 'gemini', model: 'test-lite',
          callId: 'late-journal-race', attemptIndex: 0, fallbackDepth: 0, promptVersion: 'test-prompt', success: false, latencyMs: 1 });
        await held;
        return null;
      });
      first = old.runOne();
      now += 16 * 60_000;
      const telemetryFailure = jest.spyOn(oldContainer.sourceIngestionRepo, 'recordAiResult')
        .mockImplementation(() => { throw new Error('simulated telemetry failure'); });
      const exec = recoveryDb.exec.bind(recoveryDb);
      const boundary = jest.spyOn(recoveryDb, 'exec').mockImplementation(sql => {
        if (sql === 'BEGIN IMMEDIATE') {
          observeLate();
          expect(oldDb.prepare('SELECT COUNT(*) AS n FROM saved_listing_retry_attempt_journal').get()).toEqual({ n: 1 });
        }
        exec(sql);
      });
      try {
        const recovery = new SavedListingRetryWorker(recoveryContainer, async (_source, _envelope, observe) => {
          observe({ stage: 'SUPPLY_EXTRACTION', provider: 'gemini', model: 'test-lite',
            callId: 'after-journal-race', attemptIndex: 0, fallbackDepth: 0, promptVersion: 'test-prompt', success: false, latencyMs: 1 });
          return null;
        });
        expect(await recovery.runOne()).toBe(true);
      } finally { boundary.mockRestore(); telemetryFailure.mockRestore(); }
      expect(recoveryDb.prepare('SELECT attempts,next_attempt_at FROM saved_listing_retries').get())
        .toEqual({ attempts: 2, next_attempt_at: now + 10 * 60_000 });
      expect(recoveryDb.prepare('SELECT COUNT(*) AS n FROM saved_listing_retry_attempt_journal').get()).toEqual({ n: 0 });
      expect(recoveryDb.prepare('SELECT call_id FROM ai_processing_results ORDER BY id').all())
        .toEqual([{ call_id: 'late-journal-race' }, { call_id: 'after-journal-race' }]);
    } finally {
      release();
      if (first) await first;
      clock.mockRestore();
      recoveryDb.close();
      oldDb.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('renews the claim while a provider is still running and stops renewal when finished', async () => {
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const interval = jest.spyOn(timers, 'setInterval');
    const clear = jest.spyOn(timers, 'clearInterval');
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const processor = jest.fn(async (_source, envelope: LiveListingEnvelope) => {
      await held;
      return successful(envelope);
    });
    const worker = new SavedListingRetryWorker(container, processor);
    const running = worker.runOne();
    try {
      const renew = interval.mock.calls[0]![0] as () => void;
      const handle = interval.mock.results[0]!.value;
      for (let minute = 0; minute < 16; minute++) {
        now += 60_000;
        renew();
      }
      const concurrent = new SavedListingRetryWorker(container, async () => null);
      expect(await concurrent.runOne()).toBe(false);
      release();
      expect(await running).toBe(true);
      expect(state()).toMatchObject({ classification: 'HOUSING_SUPPLY' });
      expect(clear).toHaveBeenCalledWith(handle);
    } finally {
      release();
      await running;
      clear.mockRestore();
      interval.mockRestore();
      clock.mockRestore();
    }
  });

  it('fences an expired worker from applying its result after another worker reclaims the source', async () => {
    const before = state();
    const attempt = { stage: 'SUPPLY_EXTRACTION' as const, provider: 'gemini', model: 'test-lite',
      callId: 'expired-worker', attemptIndex: 0, fallbackDepth: 0, promptVersion: 'test-prompt', success: true, latencyMs: 1 };
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const now = Date.now();
    const oldWorker = new SavedListingRetryWorker(container, async (_source, envelope, observe) => {
      observe(attempt);
      entered();
      await held;
      return successful(envelope);
    });
    const first = oldWorker.runOne(now);
    await started;
    let releaseNext!: () => void;
    const nextHeld = new Promise<void>(resolve => { releaseNext = resolve; });
    let nextEntered!: () => void;
    const nextStarted = new Promise<void>(resolve => { nextEntered = resolve; });
    const next = new SavedListingRetryWorker(container, async (_source, envelope) => {
      nextEntered();
      await nextHeld;
      const result = successful(envelope);
      return { ...result, listing: { ...result.listing, price: 650 } };
    });
    const second = next.runOne(now + 15 * 60_000 + 1);
    try {
      await nextStarted;
      const currentClaim = db.prepare('SELECT claim_token, next_attempt_at, terminal FROM saved_listing_retries').get();
      release();
      expect(await first).toBe(true);
      expect(state()).toEqual(before);
      expect(db.prepare('SELECT claim_token, next_attempt_at, terminal FROM saved_listing_retries').get()).toEqual(currentClaim);
    } finally { release(); releaseNext(); await first; await second; }
    expect(await second).toBe(true);
    expect(state()).toMatchObject({ classification: 'HOUSING_SUPPLY', last_seen_at: before?.last_seen_at });
    expect(JSON.parse(String(state()?.raw_payload_json)).listing.price).toBe(650);
    expect(db.prepare("SELECT status FROM processing_runs WHERE run_type='REPARSE' ORDER BY id").all())
      .toEqual([{ status: 'failed' }, { status: 'completed' }]);
    expect(db.prepare('SELECT call_id FROM ai_processing_results').all()).toEqual([{ call_id: 'expired-worker' }]);
    expect(db.prepare('SELECT terminal, claim_token, processing_run_id FROM saved_listing_retries').get())
      .toEqual({ terminal: 1, claim_token: null, processing_run_id: null });
  });

  it.each(['UNCLASSIFIED', null])('finalizes an expired run whose %s source no longer needs inference', async classification => {
    const runId = container.sourceIngestionRepo.createRun('REPARSE', 1);
    const now = Date.now();
    db.prepare(`INSERT INTO saved_listing_retries (source_item_id,content_hash,media_hash,attempts,
      next_attempt_at,terminal,claim_token,processing_run_id)
      SELECT id,content_hash,media_hash,1,?,0,'abandoned',? FROM source_items`).run(now - 1, runId);
    db.prepare(`UPDATE source_items SET classification=?, raw_payload_json=json_remove(raw_payload_json,
      '$.listing.review_reason', '$.processingError')`).run(classification);
    const process = jest.fn(async () => null);
    expect(await new SavedListingRetryWorker(container, process).runOne(now)).toBe(false);
    expect(process).not.toHaveBeenCalled();
    expect(db.prepare('SELECT status FROM processing_runs WHERE id=?').get(runId)).toEqual({ status: 'failed' });
    expect(db.prepare('SELECT claim_token, processing_run_id FROM saved_listing_retries').get())
      .toEqual({ claim_token: null, processing_run_id: null });
  });

  it('records a late provider outcome without leaving an unattached running REPARSE run', async () => {
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    let observeLate!: () => void;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const old = new SavedListingRetryWorker(container, async (_source, envelope, observe) => {
      observeLate = () => observe({ stage: 'SUPPLY_EXTRACTION', provider: 'gemini', model: 'test-lite',
        callId: 'late-provider', attemptIndex: 0, fallbackDepth: 0, promptVersion: 'test-prompt', success: false, latencyMs: 1 });
      await held;
      return successful(envelope);
    });
    const first = old.runOne();
    try {
      now += 16 * 60_000;
      const recovery = new SavedListingRetryWorker(container, async (_source, envelope) => successful(envelope));
      expect(await recovery.runOne()).toBe(true);
      const recoveredState = state();
      observeLate();
      expect(db.prepare(`SELECT a.call_id, r.status FROM ai_processing_results a
        JOIN processing_runs r ON r.id=a.processing_run_id`).all()).toEqual([
        { call_id: 'late-provider', status: 'failed' },
      ]);
      expect(db.prepare("SELECT COUNT(*) AS n FROM processing_runs WHERE run_type='REPARSE' AND status='running'").get())
        .toEqual({ n: 0 });
      expect(db.prepare('SELECT terminal, claim_token, processing_run_id FROM saved_listing_retries').get())
        .toEqual({ terminal: 1, claim_token: null, processing_run_id: null });
      release();
      expect(await first).toBe(true);
      expect(state()).toEqual(recoveredState);
    } finally { release(); await first; clock.mockRestore(); }
  });

  it('stops automatic retries for a saved payload that cannot be parsed by the listing schema', async () => {
    db.prepare("UPDATE source_items SET raw_payload_json=json_set(raw_payload_json, '$.listing.photos', 123) WHERE id=1").run();
    const before = state();
    const process = jest.fn(async () => null);
    const worker = new SavedListingRetryWorker(container, process);
    expect(await worker.runOne()).toBe(true);
    expect(await new SavedListingRetryWorker(container, process).runOne(Date.now() + 86_400_000)).toBe(false);
    expect(process).not.toHaveBeenCalled();
    expect(state()).toEqual(before);
    expect(db.prepare('SELECT terminal, claim_token FROM saved_listing_retries').get())
      .toEqual({ terminal: 1, claim_token: null });
    expect(db.prepare("SELECT status, error_summary FROM processing_runs WHERE run_type='REPARSE'").get())
      .toEqual({ status: 'failed', error_summary: 'Saved listing input invalid; manual review required' });
  });

  it('bounds actual failed extraction cycles and allows a changed source version to retry', async () => {
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const before = state();
    const process = jest.fn(async () => null);
    try {
      for (let failure = 0; failure < 8; failure++) {
        if (failure === 7) {
          const deferred = new SavedListingRetryWorker(container, async (_source, _envelope, _observe, defer) => {
            defer(now + 60_000);
            return null;
          });
          expect(await deferred.runOne()).toBe(true);
          expect(db.prepare('SELECT attempts, terminal FROM saved_listing_retries').get()).toEqual({ attempts: 7, terminal: 0 });
          now += 60_000;
        }
        expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(true);
        now += 86_400_000;
      }
      expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(false);
      expect(process).toHaveBeenCalledTimes(8);
      expect(state()).toEqual(before);
      expect(db.prepare('SELECT attempts, terminal, claim_token FROM saved_listing_retries').get())
        .toEqual({ attempts: 8, terminal: 1, claim_token: null });
      expect(db.prepare("SELECT status, error_summary FROM processing_runs WHERE run_type='REPARSE'").get())
        .toEqual({ status: 'failed', error_summary: 'Saved listing retry limit reached; manual review required' });
      db.prepare("UPDATE source_items SET content_hash='changed-source-version' WHERE id=1").run();
      expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(true);
      expect(db.prepare('SELECT attempts, terminal FROM saved_listing_retries').get()).toEqual({ attempts: 1, terminal: 0 });
    } finally { clock.mockRestore(); }
  });

  it('preserves the saved extraction and closes its run when application failures reach the limit', async () => {
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const before = state();
    const process = jest.fn(async (_source, envelope: LiveListingEnvelope) => successful(envelope));
    const failure = jest.spyOn(container.sourceIngestionRepo, 'hasCurrentCanonicalBinding')
      .mockImplementation(() => { throw new Error('simulated persistent application failure'); });
    try {
      for (let cycle = 0; cycle < 8; cycle++) {
        expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(true);
        now += 86_400_000;
      }
      expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(false);
      expect(process).toHaveBeenCalledTimes(1);
      expect(state()).toEqual(before);
      const retry = db.prepare('SELECT attempts, terminal, claim_token, pending_result_json, processing_run_id FROM saved_listing_retries').get()!;
      expect(retry).toMatchObject({ attempts: 8, terminal: 1, claim_token: null });
      expect(JSON.parse(String(retry.pending_result_json)).listing.price).toBe(500);
      expect(db.prepare('SELECT status, error_summary FROM processing_runs WHERE id=?').get(retry.processing_run_id))
        .toEqual({ status: 'failed', error_summary: 'Saved listing retry limit reached; manual review required' });
    } finally { failure.mockRestore(); clock.mockRestore(); }
  });

  it('starts application failure accounting when extraction is saved even if the worker stops before application', async () => {
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let enter!: () => void;
    const started = new Promise<void>(resolve => { enter = resolve; });
    let first: Promise<boolean> | undefined;
    const process = jest.fn(async (_source, envelope: LiveListingEnvelope) => successful(envelope));
    try {
      for (let cycle = 0; cycle < 7; cycle++) {
        expect(await new SavedListingRetryWorker(container, async () => null).runOne()).toBe(true);
        now += 86_400_000;
      }
      const apply = jest.spyOn(container.ingestionService, 'ingestBatch')
        .mockImplementationOnce(async () => { enter(); await held; throw new Error('interrupted application'); })
        .mockRejectedValueOnce(new Error('first application failure after reclaim'));
      try {
        first = new SavedListingRetryWorker(container, process).runOne();
        await started;
        const persisted = db.prepare('SELECT attempts, pending_result_json FROM saved_listing_retries').get();
        expect(persisted?.pending_result_json).toEqual(expect.any(String));
        now += 16 * 60_000;
        expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(true);
        expect(process).toHaveBeenCalledTimes(1);
        expect(db.prepare('SELECT attempts, terminal, pending_result_json FROM saved_listing_retries').get())
          .toEqual({ attempts: 1, terminal: 0, pending_result_json: persisted?.pending_result_json });
        expect(persisted?.attempts).toBe(0);
      } finally { release(); await first; apply.mockRestore(); }
    } finally { clock.mockRestore(); }
  });

  it('reopens a terminal Khmer24 retry when discovery accepts a corrected pin with unchanged text and media', async () => {
    const priorRole = env.HOMEASY_DEPLOYMENT_ROLE;
    env.HOMEASY_DEPLOYMENT_ROLE = 'vps';
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const listing = { source_url: 'https://www.khmer24.com/en/property/test-adid-12345678',
      title: 'Apartment for rent $500', raw_text: 'Apartment for rent $500', city: 'siem_reap' as const,
      photos: [], latitude: 13.360123, longitude: 103.862345 };
    try {
      expect(await new SavedListingRetryWorker(container, async (_source, envelope) => successful(envelope)).runOne()).toBe(true);
      expect((await ingestKhmer24Listings(container, [listing])).errors).toEqual([]);
      const process = jest.fn(async () => null);
      for (let cycle = 0; cycle < 8; cycle++) {
        expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(true);
        now += 86_400_000;
      }
      expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(false);
      const before = db.prepare("SELECT content_hash, media_hash FROM source_items WHERE source_type='KHMER24'").get();
      expect((await ingestKhmer24Listings(container, [listing])).errors).toEqual([]);
      expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(false);
      const corrected = { ...listing, latitude: 13.360223, longitude: 103.862445 };
      expect((await ingestKhmer24Listings(container, [corrected])).errors).toEqual([]);
      expect(db.prepare("SELECT content_hash, media_hash FROM source_items WHERE source_type='KHMER24'").get()).toEqual(before);
      const recover = jest.fn(async (_source, envelope: LiveListingEnvelope) => {
        expect(envelope.listing).toMatchObject({ latitude: corrected.latitude, longitude: corrected.longitude });
        return successful(envelope);
      });
      expect(await new SavedListingRetryWorker(container, recover).runOne()).toBe(true);
      expect(recover).toHaveBeenCalledTimes(1);
      expect(db.prepare('SELECT attempts, terminal FROM saved_listing_retries WHERE source_item_id=2').get())
        .toEqual({ attempts: 0, terminal: 1 });
      const row = db.prepare('SELECT classification, raw_payload_json FROM source_items WHERE id=2').get()!;
      expect(row.classification).toBe('HOUSING_SUPPLY');
      expect(JSON.parse(String(row.raw_payload_json)).listingExtraction).toMatchObject({
        latitude: corrected.latitude, longitude: corrected.longitude,
      });
    } finally { clock.mockRestore(); env.HOMEASY_DEPLOYMENT_ROLE = priorRole; }
  });

  it('fences an active retry and resets its failure count and deadline on a same-hash pin correction', async () => {
    const priorRole = env.HOMEASY_DEPLOYMENT_ROLE;
    env.HOMEASY_DEPLOYMENT_ROLE = 'vps';
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const listing = { source_url: 'https://www.khmer24.com/en/property/test-adid-12345678',
      title: 'Apartment for rent $500', city: 'siem_reap' as const, photos: [],
      latitude: 13.360123, longitude: 103.862345 };
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let oldWork: Promise<boolean> | undefined;
    try {
      await new SavedListingRetryWorker(container, async (_source, envelope) => successful(envelope)).runOne();
      expect((await ingestKhmer24Listings(container, [listing])).errors).toEqual([]);
      expect(await new SavedListingRetryWorker(container, async () => null).runOne()).toBe(true);
      now += 5 * 60_000;
      const oldProcess = jest.fn(async (_source, envelope: LiveListingEnvelope) => {
        await held;
        return successful(envelope);
      });
      oldWork = new SavedListingRetryWorker(container, oldProcess).runOne();
      expect(oldProcess).toHaveBeenCalledTimes(1);
      const oldClaim = db.prepare('SELECT claim_token, attempts, next_attempt_at FROM saved_listing_retries WHERE source_item_id=2').get();
      expect(oldClaim).toMatchObject({ attempts: 1, next_attempt_at: now + 15 * 60_000 });
      expect((await ingestKhmer24Listings(container, [listing])).errors).toEqual([]);
      expect(await new SavedListingRetryWorker(container, async () => null).runOne()).toBe(false);
      expect(db.prepare('SELECT claim_token, attempts, next_attempt_at FROM saved_listing_retries WHERE source_item_id=2').get()).toEqual(oldClaim);

      const corrected = { ...listing, latitude: 13.360223, longitude: 103.862445 };
      expect((await ingestKhmer24Listings(container, [corrected])).errors).toEqual([]);
      expect(await new SavedListingRetryWorker(container, async (_source, envelope) => successful(envelope)).runOne()).toBe(true);
      const recovered = db.prepare('SELECT classification, raw_payload_json FROM source_items WHERE id=2').get();
      expect(recovered?.classification).toBe('HOUSING_SUPPLY');
      expect(JSON.parse(String(recovered?.raw_payload_json)).listingExtraction).toMatchObject({
        latitude: corrected.latitude, longitude: corrected.longitude,
      });
      release();
      expect(await oldWork).toBe(true);
      expect(db.prepare('SELECT classification, raw_payload_json FROM source_items WHERE id=2').get()).toEqual(recovered);
      expect(db.prepare('SELECT terminal, attempts, claim_token FROM saved_listing_retries WHERE source_item_id=2').get())
        .toEqual({ terminal: 1, attempts: 0, claim_token: null });
    } finally { release(); await oldWork; clock.mockRestore(); env.HOMEASY_DEPLOYMENT_ROLE = priorRole; }
  });

  it('retains a pending extraction on unchanged discovery but invalidates it on a same-hash pin correction', async () => {
    const priorRole = env.HOMEASY_DEPLOYMENT_ROLE;
    env.HOMEASY_DEPLOYMENT_ROLE = 'vps';
    const listing = { source_url: 'https://www.khmer24.com/en/property/test-adid-12345678',
      title: 'Apartment for rent $500', city: 'siem_reap' as const, photos: [],
      latitude: 13.360123, longitude: 103.862345 };
    try {
      await new SavedListingRetryWorker(container, async (_source, envelope) => successful(envelope)).runOne();
      expect((await ingestKhmer24Listings(container, [listing])).errors).toEqual([]);
      const process = jest.fn(async (_source, envelope: LiveListingEnvelope) => successful(envelope));
      const failure = jest.spyOn(container.sourceIngestionRepo, 'hasCurrentCanonicalBinding')
        .mockImplementation(() => { throw new Error('simulated application failure'); });
      try {
        expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(true);
      } finally { failure.mockRestore(); }
      const pending = db.prepare('SELECT pending_result_json, next_attempt_at, attempts FROM saved_listing_retries WHERE source_item_id=2').get();
      expect(pending?.pending_result_json).toEqual(expect.any(String));
      expect((await ingestKhmer24Listings(container, [listing])).errors).toEqual([]);
      expect(db.prepare('SELECT pending_result_json, next_attempt_at, attempts FROM saved_listing_retries WHERE source_item_id=2').get()).toEqual(pending);
      expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(false);
      const corrected = { ...listing, latitude: 13.360223, longitude: 103.862445 };
      expect((await ingestKhmer24Listings(container, [corrected])).errors).toEqual([]);
      expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(true);
      expect(process).toHaveBeenCalledTimes(2);
      expect(process.mock.calls[1]?.[1].listing).toMatchObject({ latitude: corrected.latitude, longitude: corrected.longitude });
      expect(db.prepare('SELECT terminal, pending_result_json, attempts FROM saved_listing_retries WHERE source_item_id=2').get())
        .toEqual({ terminal: 1, pending_result_json: null, attempts: 0 });
    } finally { env.HOMEASY_DEPLOYMENT_ROLE = priorRole; }
  });

  it('does not start a ninth inference when reclaiming the interrupted eighth failed cycle', async () => {
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const process = jest.fn(async () => null);
      for (let cycle = 0; cycle < 7; cycle++) {
        expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(true);
        now += 86_400_000;
      }
      const late = new SavedListingRetryWorker(container, async (_source, _envelope, observe) => {
        now += 16 * 60_000;
        observe({ stage: 'SUPPLY_EXTRACTION', provider: 'gemini', model: 'test-lite',
          callId: 'last-interrupted-cycle', attemptIndex: 0, fallbackDepth: 0, promptVersion: 'test-prompt', success: false, latencyMs: 1 });
        return null;
      });
      expect(await late.runOne()).toBe(true);
      expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(true);
      expect(await new SavedListingRetryWorker(container, process).runOne()).toBe(false);
      expect(process).toHaveBeenCalledTimes(7);
      expect(db.prepare('SELECT attempts, terminal, claim_token FROM saved_listing_retries').get())
        .toEqual({ attempts: 8, terminal: 1, claim_token: null });
    } finally { clock.mockRestore(); }
  });

  it('stops retrying a successful but ambiguous admission', async () => {
    const process = jest.fn(async (_source, envelope: LiveListingEnvelope) => ({ ...envelope, classification: 'UNCLASSIFIED' as const }));
    const worker = new SavedListingRetryWorker(container, process);
    expect(await worker.runOne()).toBe(true);
    expect(await worker.runOne(Date.now() + 86_400_000)).toBe(false);
    expect(state()).toMatchObject({ classification: 'UNCLASSIFIED', raw_text: raw.raw_text });
    expect(JSON.parse(String(state()?.raw_payload_json)).listing.review_reason).toBe('AI extraction requires manual review');
  });

  it('does not promote an unclassified saved Khmer24 display heading to original evidence', async () => {
    await new SavedListingRetryWorker(container, async (_source, envelope) => successful(envelope)).runOne();
    const listing = {
      title: 'House in Chreav', raw_text: 'House for rent in Siem Reap, $350/month',
      city: 'siem_reap', photos: [], source_url: 'https://www.khmer24.com/en/property/legacy-adid-89123464',
    };
    const discovery = await container.ingestionService.ingestBatch(new Khmer24LiveAdapter(async function* () {
      yield { listing, sourceName: 'Khmer24 Siem Reap', sourceId: 'siem-reap',
        sourceUrl: 'https://www.khmer24.com/en', classification: 'UNCLASSIFIED', processingError: 'LLM extraction unavailable' };
    }), { runType: 'DISCOVERY', ingestionMethod: 'KHMER24_SCRAPER' });
    expect(discovery.errors).toEqual([{ externalId: '89123464', message: 'LLM extraction unavailable' }]);
    expect(discovery.newSourceItems).toBe(1);
    const batch = jest.spyOn(extractor, 'extractListingsBatchWithLLM').mockResolvedValue(new Map());
    try {
      expect(await new SavedListingRetryWorker(container).runOne()).toBe(true);
      expect(batch.mock.calls[0]?.[0][0]?.text).toBe(listing.raw_text);
    } finally {
      batch.mockRestore();
    }
  });

  it('acknowledges Khmer24 on the inference host before AI and recovers its saved version once', async () => {
    const priorRole = env.HOMEASY_DEPLOYMENT_ROLE;
    const enrich = jest.spyOn(khmer24Scraper, 'enrichListingsWithLLM').mockImplementation(async (listings) => listings);
    env.HOMEASY_DEPLOYMENT_ROLE = 'vps';
    try {
      const listing = { source_url: 'https://www.khmer24.com/en/property/test-adid-12345678',
        title: 'Apartment for rent $500', city: 'siem_reap', photos: ['https://example.com/apartment.jpg'] };
      const first = await ingestKhmer24Listings(container, [listing]);
      expect(first.errors).toEqual([]);
      expect(first.newSourceItems).toBe(1);
      expect(enrich).not.toHaveBeenCalled();
      const select = () => db.prepare("SELECT id,classification,raw_text,last_seen_at,raw_payload_json FROM source_items WHERE source_type='KHMER24'").get();
      const before = select();
      expect(before).toMatchObject({ classification: 'UNCLASSIFIED', raw_text: listing.title });
      await new SavedListingRetryWorker(container, async (source, envelope) =>
        source === 'KHMER24' ? successful(envelope) : null).runOne();
      // The Facebook fixture precedes Khmer24; the first attempt defers it.
      await new SavedListingRetryWorker(container, async (_source, envelope) => successful(envelope)).runOne();
      expect(select()).toMatchObject({ id: before?.id, classification: 'HOUSING_SUPPLY', raw_text: listing.title, last_seen_at: before?.last_seen_at });
      expect(JSON.parse(String(select()?.raw_payload_json)).listing.photos).toEqual(listing.photos);
      expect(db.prepare("SELECT COUNT(*) AS n FROM canonical_listing_source_occurrences WHERE source_item_id=?").get(before?.id as number)).toEqual({ n: 1 });
      expect((await ingestKhmer24Listings(container, [listing])).newSourceItems).toBe(0);
      expect(select()?.classification).toBe('HOUSING_SUPPLY');
      expect(enrich).not.toHaveBeenCalled();
    } finally {
      env.HOMEASY_DEPLOYMENT_ROLE = priorRole;
      enrich.mockRestore();
    }
  });

  it('does not manufacture a Khmer24 original body from a previously enriched display', async () => {
    const priorRole = env.HOMEASY_DEPLOYMENT_ROLE;
    env.HOMEASY_DEPLOYMENT_ROLE = 'vps';
    try {
      await new SavedListingRetryWorker(container, async (_source, envelope) => successful(envelope)).runOne();
      const listing = {
        source_url: 'https://www.khmer24.com/en/property/test-adid-89123465',
        source_title: 'House for rent in Siem Reap', title: 'House in Chreav',
        description: 'Four bedrooms in Chreav', city: 'siem_reap', photos: [],
        is_real_estate: true,
      };
      expect((await ingestKhmer24Listings(container, [listing])).errors).toEqual([]);
      const select = () => db.prepare("SELECT id, raw_text, content_hash, raw_payload_json FROM source_items WHERE source_type='KHMER24'").get()!;
      const before = select();
      expect(before.raw_text).toBeNull();
      expect(JSON.parse(String(before.raw_payload_json)).listing).toMatchObject({ source_title: listing.source_title });
      expect(JSON.parse(String(before.raw_payload_json)).listing.raw_text).toBeUndefined();
      const processor = jest.fn(async (_source, envelope: LiveListingEnvelope) => {
        expect(envelope.listing.raw_text).toBeUndefined();
        return successful(envelope);
      });
      expect(await new SavedListingRetryWorker(container, processor).runOne()).toBe(true);
      expect(processor).toHaveBeenCalledTimes(1);
      expect(select()).toMatchObject({ id: before.id, raw_text: null, content_hash: before.content_hash });
      expect(db.prepare('SELECT COUNT(*) AS n FROM source_item_versions WHERE source_item_id=?').get(before.id)).toEqual({ n: 1 });
      expect((await ingestKhmer24Listings(container, [{ ...listing, title: 'New display title' }])).newVersions).toBe(0);
    } finally {
      env.HOMEASY_DEPLOYMENT_ROLE = priorRole;
    }
  });

  it.each([undefined, '', '  Original body $500/month  '])('retains acquired Khmer24 evidence through raw-first ingestion and retry (%j)', async (rawText) => {
    const priorRole = env.HOMEASY_DEPLOYMENT_ROLE;
    env.HOMEASY_DEPLOYMENT_ROLE = 'vps';
    try {
      await new SavedListingRetryWorker(container, async (_source, envelope) => successful(envelope)).runOne();
      const listing = {
        source_url: 'https://www.khmer24.com/en/property/test-adid-89123468',
        source_title: 'Original apartment heading', source_text_origin: 'khmer24_json_ld_product' as const,
        raw_text: rawText, title: 'Display title', description: 'Generated display body', city: 'siem_reap', photos: [],
      };
      expect((await ingestKhmer24Listings(container, [listing])).errors).toEqual([]);
      const select = () => db.prepare("SELECT id, raw_text, content_hash, raw_payload_json FROM source_items WHERE source_type='KHMER24'").get()!;
      const before = select();
      expect(before.raw_text).toBe(rawText ?? null);
      expect(JSON.parse(String(before.raw_payload_json)).listing.source_text_origin).toBe(listing.source_text_origin);
      const processor = jest.fn(async (_source, envelope: LiveListingEnvelope): Promise<LiveListingEnvelope> => {
        expect(envelope.listing.source_title).toBe(listing.source_title);
        expect(envelope.listing.raw_text).toBe(rawText);
        expect(envelope.listing.source_text_origin).toBe(listing.source_text_origin);
        const result = successful(envelope);
        return { ...result, listing: { ...result.listing, raw_text: 'Generated body', source_title: 'Generated heading',
          source_text_origin: 'khmer24_dom_detail' } };
      });
      expect(await new SavedListingRetryWorker(container, processor).runOne()).toBe(true);
      expect(processor).toHaveBeenCalledTimes(1);
      expect(select()).toMatchObject({ id: before.id, raw_text: rawText ?? null, content_hash: before.content_hash });
      const retained = JSON.parse(String(select().raw_payload_json)).listing;
      expect(retained.source_title).toBe(listing.source_title);
      expect(retained.source_text_origin).toBe(listing.source_text_origin);
      expect(retained.raw_text).toBe(rawText);
      expect(db.prepare('SELECT COUNT(*) AS n FROM source_item_versions WHERE source_item_id=?').get(before.id)).toEqual({ n: 1 });
    } finally {
      env.HOMEASY_DEPLOYMENT_ROLE = priorRole;
    }
  });

  it.each([false, true])('holds a historical Khmer24 body without retained provenance (pending result: %s)', async (pending) => {
    await new SavedListingRetryWorker(container, async (_source, envelope) => successful(envelope)).runOne();
    const listing = {
      source_url: 'https://www.khmer24.com/en/property/test-adid-89123466',
      source_title: 'House for rent in Siem Reap', title: 'House in Chreav',
      description: 'Four bedrooms in Chreav', city: 'siem_reap', photos: [],
      review_status: 'pending' as const, review_reason: 'LLM extraction unavailable',
    };
    await container.ingestionService.ingestBatch(new Khmer24LiveAdapter(async function* () {
      yield { listing, sourceName: 'Khmer24 Siem Reap', sourceId: 'siem-reap',
        sourceUrl: 'https://www.khmer24.com/en', classification: 'UNCLASSIFIED' };
    }), { runType: 'DISCOVERY', ingestionMethod: 'KHMER24_SCRAPER' });
    const contaminated = `${listing.title}\n${listing.description}`;
    const hash = createHash('sha256').update(contaminated).digest('hex');
    db.prepare("UPDATE source_items SET raw_text=?, content_hash=? WHERE source_type='KHMER24'").run(contaminated, hash);
    const select = () => db.prepare("SELECT * FROM source_items WHERE source_type='KHMER24'").get()!;
    const before = select();
    const versions = db.prepare('SELECT * FROM source_item_versions WHERE source_item_id=? ORDER BY id').all(before.id);
    if (pending) {
      const inputHash = createHash('sha256').update(JSON.stringify([
        before.content_hash, before.media_hash, before.raw_text, before.raw_payload_json,
      ])).digest('hex');
      const runId = container.sourceIngestionRepo.createRun('REPARSE', Number(before.source_registry_id));
      const result = successful(JSON.parse(String(before.raw_payload_json)));
      db.prepare(`INSERT INTO saved_listing_retries (source_item_id, content_hash, media_hash, input_revision,
        attempts, next_attempt_at, terminal, processing_run_id, pending_input_hash, pending_result_json)
        VALUES (?, ?, ?, ?, 0, 0, 0, ?, ?, ?)`)
        .run(before.id, before.content_hash, before.media_hash, before.retry_input_revision, runId, inputHash, JSON.stringify(result));
    }
    const processor = jest.fn(async (_source, envelope: LiveListingEnvelope) => successful(envelope));
    expect(await new SavedListingRetryWorker(container, processor).runOne()).toBe(true);
    expect(processor).not.toHaveBeenCalled();
    expect(select()).toEqual(before);
    expect(db.prepare('SELECT * FROM source_item_versions WHERE source_item_id=? ORDER BY id').all(before.id)).toEqual(versions);
    expect(db.prepare('SELECT terminal, pending_result_json, pending_input_hash, claim_token FROM saved_listing_retries WHERE source_item_id=?').get(before.id))
      .toEqual({ terminal: 1, pending_result_json: null, pending_input_hash: null, claim_token: null });
    expect(db.prepare(`SELECT status, error_summary FROM processing_runs WHERE id=(
      SELECT processing_run_id FROM saved_listing_retries WHERE source_item_id=?)`).get(before.id))
      .toEqual({ status: 'failed', error_summary: 'Saved Khmer24 source text provenance uncertain; manual review required' });
    const previousRole = env.HOMEASY_DEPLOYMENT_ROLE;
    env.HOMEASY_DEPLOYMENT_ROLE = 'vps';
    try {
      const fresh = { ...listing, raw_text: contaminated, source_text_origin: 'khmer24_json_ld_product' as const };
      expect(await ingestKhmer24Listings(container, [fresh])).toMatchObject({ updatedSourceItems: 1, newVersions: 0, errors: [] });
      const corrected = select();
      expect(corrected.content_hash).toBe(before.content_hash);
      expect(Number(corrected.retry_input_revision)).toBeGreaterThan(Number(before.retry_input_revision));
      expect(await new SavedListingRetryWorker(container, processor).runOne()).toBe(true);
      expect(processor).toHaveBeenCalledTimes(1);
      expect(select().classification).toBe('HOUSING_SUPPLY');
      expect(db.prepare('SELECT * FROM source_item_versions WHERE source_item_id=? ORDER BY id').all(before.id)).toEqual(versions);
    } finally { env.HOMEASY_DEPLOYMENT_ROLE = previousRole; }
  });

  it('reprocesses a same-hash confirmed Khmer24 heading through VPS discovery and an existing canonical binding', async () => {
    const priorRole = env.HOMEASY_DEPLOYMENT_ROLE;
    env.HOMEASY_DEPLOYMENT_ROLE = 'vps';
    try {
      await new SavedListingRetryWorker(container, async (_source, envelope) => successful(envelope)).runOne();
      const listing = { source_url: 'https://www.khmer24.com/en/property/test-adid-89123469',
        source_title: 'House for rent in Sla Kram', raw_text: 'For rent in Siem Reap. $500/month.',
        title: 'Unverified heading', city: 'siem_reap' as const, photos: [] };
      const first = await ingestKhmer24Listings(container, [listing]);
      expect(first.newVersions).toBe(1);
      expect(await new SavedListingRetryWorker(container, async (_source, envelope) => {
        const result = successful(envelope);
        return { ...result, listing: { ...result.listing, category: 'house', property_type: 'Private House' } };
      }).runOne()).toBe(true);
      const select = () => db.prepare("SELECT * FROM source_items WHERE external_id='89123469'").get()!;
      const before = select();
      const bindings = () => db.prepare('SELECT listing_id,is_current FROM canonical_listing_source_occurrences WHERE source_item_id=? ORDER BY id').all(before.id);
      const initialBindings = bindings();
      expect(initialBindings).toHaveLength(1);
      expect(before.classification).toBe('HOUSING_SUPPLY');
      const listingId = Number(initialBindings[0]!.listing_id);
      const projection = () => db.prepare(`SELECT l.category,l.property_type,l.sangkat,l.explicit_location,
        p.property_type AS physical_type,p.sangkat AS physical_sangkat,p.canonical_address
        FROM canonical_listings l JOIN canonical_properties p ON p.id=l.property_id WHERE l.id=?`).get(listingId);
      expect(projection()).toEqual({ category: 'house', property_type: 'Private House', sangkat: 'Sla Kram',
        explicit_location: 'Sla Kram', physical_type: 'Private House', physical_sangkat: 'Sla Kram', canonical_address: 'Sla Kram' });
      // Use an approved fixture to exercise the public catalog's actual filters.
      db.prepare("UPDATE canonical_listing_moderation SET review_status='approved' WHERE listing_id=?").run(listingId);
      const search = (category: string, location: string) => container.canonicalListingRepo.searchProperties({
        city: 'siem_reap', type: 'rent', category, locations: [location],
      }).items.map(item => item.id);
      expect(search('house', 'Sla Kram')).toContain(listingId);
      expect(search('apartment', 'Chreav')).not.toContain(listingId);
      const corrected = { ...listing, source_title: 'Apartment for rent in Chreav', source_text_origin: 'khmer24_json_ld_product' as const };
      expect(await ingestKhmer24Listings(container, [corrected])).toMatchObject({ updatedSourceItems: 1, newVersions: 0, errors: [] });
      const recovered = select();
      expect(recovered.classification).toBe('UNCLASSIFIED');
      expect(JSON.parse(String(recovered.raw_payload_json)).listing).toMatchObject({ source_title: corrected.source_title, source_text_origin: corrected.source_text_origin });
      expect(recovered.content_hash).toBe(before.content_hash);
      expect(Number(recovered.retry_input_revision)).toBeGreaterThan(Number(before.retry_input_revision));
      expect(bindings()).toEqual(initialBindings);
      const retry = jest.fn(async (_source, envelope: LiveListingEnvelope) => {
        expect(envelope.listing.source_title).toBe(corrected.source_title);
        const result = successful(envelope);
        return { ...result, listing: { ...result.listing, property_type: 'Apartment' } };
      });
      const reconcile = jest.spyOn(CanonicalShadowService.prototype, 'reconcileSourceItemsScoped');
      try {
        expect(await new SavedListingRetryWorker(container, retry).runOne()).toBe(true);
        expect(retry).toHaveBeenCalledTimes(1);
        expect(reconcile).toHaveBeenCalledWith([before.id], expect.any(String));
      } finally { reconcile.mockRestore(); }
      expect(select().classification).toBe('HOUSING_SUPPLY');
      expect(bindings()).toEqual(initialBindings);
      expect(projection()).toEqual({ category: 'apartment', property_type: 'Apartment', sangkat: 'Chreav',
        explicit_location: 'Chreav', physical_type: 'Apartment', physical_sangkat: 'Chreav', canonical_address: 'Chreav' });
      expect(search('house', 'Sla Kram')).not.toContain(listingId);
      expect(search('apartment', 'Chreav')).toContain(listingId);
      expect(await ingestKhmer24Listings(container, [corrected])).toMatchObject({ unchangedSourceItems: 1, newVersions: 0 });
    } finally { env.HOMEASY_DEPLOYMENT_ROLE = priorRole; }
  });

  it('retains source identity through local inline enrichment of legacy collector input', async () => {
    const priorRole = env.HOMEASY_DEPLOYMENT_ROLE;
    env.HOMEASY_DEPLOYMENT_ROLE = undefined;
    const listing = {
      source_url: 'https://www.khmer24.com/en/property/test-adid-89123467',
      title: 'Apartment for rent in Siem Reap', description: '$500 per month', city: 'siem_reap', photos: [],
    };
    const originalBody = `${listing.title}\n${listing.description}`;
    const enrich = jest.spyOn(khmer24Scraper, 'enrichListingsWithLLM').mockImplementation(async listings => listings.map(item => ({
      ...item, title: 'Generated display title', description: 'Generated display description',
      is_real_estate: true, review_status: 'approved' as const,
    })));
    try {
      expect((await ingestKhmer24Listings(container, [listing])).newVersions).toBe(1);
      const before = db.prepare("SELECT id, raw_text, raw_payload_json, content_hash FROM source_items WHERE source_type='KHMER24'").get()!;
      expect(before.raw_text).toBe(originalBody);
      expect(JSON.parse(String(before.raw_payload_json)).listing).toMatchObject({
        source_title: listing.title, raw_text: originalBody,
      });
      expect(before.content_hash).toBe(createHash('sha256').update(originalBody).digest('hex'));
      expect(await ingestKhmer24Listings(container, [listing])).toMatchObject({ newVersions: 0, unchangedSourceItems: 1 });
      expect(enrich).toHaveBeenCalledTimes(1);
    } finally {
      enrich.mockRestore();
      env.HOMEASY_DEPLOYMENT_ROLE = priorRole;
    }
  });

  it('does not let a raw-only rediscovery with new photos erase successful extraction', async () => {
    await new SavedListingRetryWorker(container, async (_source, envelope) => successful(envelope)).runOne();
    await ingestFacebookGroupListings(container, target, [{ ...raw, photos: ['https://example.com/image.jpg'] }]);
    expect(state()?.classification).toBe('HOUSING_SUPPLY');
    expect(JSON.parse(String(state()?.raw_payload_json)).listing.price).toBe(500);
  });
});
