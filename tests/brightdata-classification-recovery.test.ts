import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { BrightDataJobStore, buildBrightDataPlan } from '../src/services/brightdata-job-control';

const groupId = '385053483002145';
const url = 'https://www.facebook.com/groups/' + groupId;
const acquiredAt = '2026-12-04T06:01:00.000Z';
let dir: string;
let filename: string;
let store: BrightDataJobStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-classification-recovery-'));
  filename = path.join(dir, 'control.sqlite');
  store = new BrightDataJobStore(filename);
});
afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function groupReport(supply = 1, irrelevant = 0) {
  return {
    groupName: 'Fixture', groupUrl: url, rawPosts: supply + irrelevant,
    housingSupply: supply, housingDemand: 0, housingAdjacent: 0, irrelevant, unclassified: 0,
    uniqueSupply: supply, uniqueDemand: 0, duplicateSupplyCount: 0, duplicateDemandCount: 0,
    firstSeenSupply: supply, firstSeenDemand: 0, outOfAreaSupply: 0,
    duplicateSupplyRate: 0, duplicateDemandRate: 0, supplyPer100Posts: supply ? 100 : 0, demandPer100Posts: 0,
  };
}

function collectedJob() {
  const job = store.enqueue({
    scope: 'top3', budget: 2, startDate: '2026-12-03', endDate: '2026-12-04',
    groupIds: [groupId], groupCount: 1, perGroupLimit: 2, maxRequests: 1,
  }, 0, 0, 'fixture', 'primary');
  const db = new DatabaseSync(filename);
  try {
    db.prepare(`INSERT INTO brightdata_schedule_windows
      (window_key,day,hour,bucket,phase,budget,status,job_id,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).run('2026-12-04T13:00:00+07:00', '2026-12-04', 13, 'primary', 'calibration', 2, 'queued', job.id, acquiredAt);
    store.claimNext(new Date('2026-12-04T06:00:00Z'));
    db.prepare(`INSERT INTO brightdata_quota_requests
      (request_id,month,job_id,run_id,group_url,bucket,cap,state,records_received,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run('request', '2026-12', job.id, job.runId, url, 'primary', 2, 'completed', 1, '2026-12-04T06:00:01.000Z', acquiredAt);
  } finally { db.close(); }
  const result = { sourceRunId: job.runId, acquiredAt, recordsReceived: 1 };
  store.update(job.id, 'classifying', { result });
  fs.writeFileSync(path.join(dir, job.runId + '_group_raw.json'), JSON.stringify({
    requestId: 'request', request: { input: [{ url, start_date: job.startDate, end_date: job.endDate }], limit_per_input: 2 },
    status: 200, response: [{ post_id: 'fixture' }],
  }));
  fs.writeFileSync(path.join(dir, job.runId + '_summary.json'), JSON.stringify({
    totalGroups: 1, groupsAttempted: 1, recordsReceived: 1, stopReason: null,
    results: [{ name: 'Fixture', url, status: 'success', recordsReceived: 1, recordsReturned: 1, httpStatus: 200 }],
  }));
  return { job, result };
}

test('restart claims only classification for a completed scheduled acquisition even after the collection window', () => {
  const { job, result } = collectedJob();
  store.close();
  store = new BrightDataJobStore(filename);
  expect(store.recoverInterrupted()).toBe(1);
  expect(store.get(job.id)).toMatchObject({ status: 'queued', result, classificationAttempts: 1 });
  const retry = store.claimNext(new Date(Date.now() + 600000));
  expect(retry).toMatchObject({ id: job.id, runId: job.runId, status: 'classifying', result, classificationAttempts: 2 });
  expect(store.claimNext(new Date(Date.now() + 600000))).toBeNull();
});

test('interrupted classification without acquisition identity requires operator review', () => {
  const { job } = collectedJob();
  store.update(job.id, 'classifying', { result: { recordsReceived: 1 } });
  store.recoverInterrupted();
  expect(store.get(job.id)?.status).toBe('needs_review');
  expect(store.claimNext(new Date(Date.now() + 600000))).toBeNull();
});

test('interruption during collection still requires review', () => {
  const { job } = collectedJob();
  store.update(job.id, 'collecting');
  store.recoverInterrupted();
  expect(store.get(job.id)?.status).toBe('needs_review');
  expect(store.claimNext(new Date(Date.now() + 600000))).toBeNull();
});

test('classification terminal review cannot enter the legacy paid collection resume path', () => {
  const job = store.enqueue(buildBrightDataPlan('top3', 1000), 15, 15, 'legacy-plan');
  store.claimNext();
  store.beginClassification(job.id, { recordsReceived: 1 });
  store.classificationFailed(job.id, 'offline classification failure');
  expect(store.get(job.id)).toMatchObject({ status: 'needs_review', classificationAttempts: 1 });
  expect(() => store.resumeReviewed(job.id, job.runId)).toThrow(/review/i);
  expect(store.claimNext()).toBeNull();
});

describe('offline classification worker recovery', () => {
  const retryTime = () => new Date(Date.now() + 600000);
  const notify = jest.fn(async () => {});
  let originalDatabasePath: string | undefined;
  let originalProviderKey: string | undefined;

  beforeEach(() => {
    originalDatabasePath = process.env.DATABASE_PATH;
    originalProviderKey = process.env.BRIGHTDATA_API_KEY;
    process.env.DATABASE_PATH = path.join(dir, 'isolated-ingestion.sqlite');
    delete process.env.BRIGHTDATA_API_KEY;
    notify.mockClear();
  });
  afterEach(() => {
    if (originalDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = originalDatabasePath;
    if (originalProviderKey === undefined) delete process.env.BRIGHTDATA_API_KEY;
    else process.env.BRIGHTDATA_API_KEY = originalProviderKey;
  });

  const readLedger = () => {
    const db = new DatabaseSync(filename, { readOnly: true });
    try { return db.prepare('SELECT * FROM brightdata_quota_requests').all(); }
    finally { db.close(); }
  };

  test('failure notification includes private-evidence categories without exposing raw messages', async () => {
    const { executeJob } = await import('../src/brightdata-worker');
    const { job } = collectedJob();
    store.recoverInterrupted();
    const retry = store.claimNext(retryTime())!;
    const run = jest.fn(async (_script: string, _args: string[], vars: Record<string, string>) => {
      const evidencePath = path.join(dir, `${vars.BRIGHTDATA_RUN_ID}_ingestion_errors.json`);
      fs.writeFileSync(evidencePath, JSON.stringify({
        runId: vars.BRIGHTDATA_RUN_ID,
        errors: [{ externalId: 'private-id', message: 'UNIQUE constraint failed: private-content' }],
      }));
      // The worker rejects evidence older than the attempt start. Filesystems
      // that truncate mtime to whole seconds would otherwise make this test
      // fail deterministically (floor(write) < Date.now() at attempt start);
      // pin the mtime just past the attempt so the check stays precision-free.
      const pastAttemptStart = new Date(Date.now() + 10_000);
      fs.utimesSync(evidencePath, pastAttemptStart, pastAttemptStart);
      throw new Error('classifier exited');
    });
    await executeJob(retry, store, { directory: dir, run, notify });
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ id: job.id }), expect.stringContaining('ограничения базы 1'));
    expect(JSON.stringify(notify.mock.calls)).not.toContain('private-content');
  });

  test('runs classification alone after restart, preserves acquisition and quota, and completes', async () => {
    const { executeJob, buildCollectionArgs } = await import('../src/brightdata-worker');
    const { resolveBrightDataAcquisition } = await import('../src/services/brightdata-acquisition');
    const { job, result } = collectedJob();
    const ledger = readLedger();
    store.recoverInterrupted();
    expect(store.claimNext()).toBeNull();
    const retry = store.claimNext(retryTime())!;
    expect(() => buildCollectionArgs(retry)).toThrow(/classification/i);
    const run = jest.fn(async (script: string, args: string[], vars: Record<string, string>) => {
      expect(script).toBe('brightdata-classify');
      expect(args).toEqual([]);
      expect(vars).toMatchObject({ BRIGHTDATA_CONTROL_JOB_ID: job.id, BRIGHTDATA_SOURCE_RUN_ID: job.runId, BRIGHTDATA_CONTROL_DB: filename });
      expect(vars.BRIGHTDATA_API_KEY).toBe('');
      expect(resolveBrightDataAcquisition({ controlDb: filename, jobId: job.id, sourceRunId: job.runId }).context.acquisition)
        .toEqual({ runId: job.runId, batchId: job.runId, acquiredAt });
      fs.writeFileSync(path.join(dir, vars.BRIGHTDATA_RUN_ID + '_group_report.json'), JSON.stringify({
        runId: vars.BRIGHTDATA_RUN_ID, totalRaw: 1, totalUniqueSupply: 1, totalUniqueDemand: 0,
        classificationCounts: { HOUSING_SUPPLY: 1, HOUSING_DEMAND: 0, HOUSING_ADJACENT: 0, IRRELEVANT: 0, UNCLASSIFIED: 0 },
        supplyStats: { supplyPosts: 1, repostClusters: 1, extractedClusters: 1 },
        demandStats: { demandPosts: 0, extracted: 0 }, reports: [groupReport()],
      }));
    });
    await executeJob(retry, store, { directory: dir, run, notify });
    expect(run).toHaveBeenCalledTimes(1);
    expect(store.get(job.id)).toMatchObject({ status: 'completed', classificationAttempts: 2, result: { ...result, totalUniqueSupply: 1 } });
    expect(readLedger()).toEqual(ledger);
    expect(store.claimNext(retryTime())).toBeNull();
  });

  test('classification errors and restarts share a durable finite attempt budget', async () => {
    const { executeJob } = await import('../src/brightdata-worker');
    const { job, result } = collectedJob();
    const ledger = readLedger();
    const run = jest.fn(async (_script: string, _args: string[], _vars: Record<string, string>) => { throw new Error('offline classification failure'); });
    store.classificationFailed(job.id, 'initial failure');
    expect(store.get(job.id)).toMatchObject({ status: 'queued', classificationAttempts: 1, result });
    const second = store.claimNext(retryTime())!;
    await executeJob(second, store, { directory: dir, run, notify });
    expect(store.get(job.id)).toMatchObject({ status: 'queued', classificationAttempts: 2, result });
    store.close();
    store = new BrightDataJobStore(filename);
    expect(store.recoverInterrupted()).toBe(0);
    const third = store.claimNext(retryTime())!;
    expect(third.classificationAttempts).toBe(3);
    // A crash after the final claim consumes that attempt even if no child returns.
    store.close();
    store = new BrightDataJobStore(filename);
    expect(store.recoverInterrupted()).toBe(1);
    expect(store.get(job.id)).toMatchObject({ status: 'needs_review', classificationAttempts: 3, result });
    expect(store.get(job.id)?.error).toMatch(/operator review/i);
    expect(store.claimNext(retryTime())).toBeNull();
    expect(() => store.enqueue(job, 0, 0, 'another-job')).toThrow(/review/i);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toBe('brightdata-classify');
    expect(readLedger()).toEqual(ledger);
  });

  test.each(['missing raw', 'wrong request', 'invalid summary', 'incomplete ledger'])(
    'requires operator review without spawning any script for %s',
    async failure => {
      const { executeJob } = await import('../src/brightdata-worker');
      const { job, result } = collectedJob();
      const rawPath = path.join(dir, job.runId + '_group_raw.json');
      const summaryPath = path.join(dir, job.runId + '_summary.json');
      store.recoverInterrupted();
      const retry = store.claimNext(retryTime())!;
      if (failure === 'missing raw') fs.unlinkSync(rawPath);
      if (failure === 'wrong request') {
        const raw = JSON.parse(fs.readFileSync(rawPath, 'utf8'));
        fs.writeFileSync(rawPath, JSON.stringify({ ...raw, requestId: 'wrong' }));
      }
      if (failure === 'invalid summary') {
        const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
        fs.writeFileSync(summaryPath, JSON.stringify({ ...summary, recordsReceived: 0 }));
      }
      if (failure === 'incomplete ledger') {
        const db = new DatabaseSync(filename);
        try { db.exec("UPDATE brightdata_quota_requests SET state='accepted'"); }
        finally { db.close(); }
      }
      const run = jest.fn(async () => {});
      await executeJob(retry, store, { directory: dir, run, notify });
      expect(run).not.toHaveBeenCalled();
      expect(store.get(job.id)).toMatchObject({ status: 'needs_review', result });
      expect(store.claimNext(retryTime())).toBeNull();
    },
  );

  test('cancelling a recovered classification with an existing report requires review', () => {
    const { job } = collectedJob();
    fs.writeFileSync(path.join(dir, job.runId + '_ai_group_report.json'), '{}');
    store.recoverInterrupted();
    store.requestCancel(job.id);
    expect(store.get(job.id)).toMatchObject({ status: 'needs_review', cancelRequested: true });
    expect(() => store.enqueue(job, 0, 0, 'another-job')).toThrow(/review/i);
    expect(store.claimNext(retryTime())).toBeNull();
  });

  test('ordinary queued collection can still be cancelled', () => {
    const job = store.enqueue(buildBrightDataPlan('top3', 1000), 0, 0, 'fixture');
    expect(store.requestCancel(job.id)).toMatchObject({ status: 'cancelled', cancelRequested: true });
  });

  test('rejects stale collection claim before launching any subprocess', async () => {
    const { executeJob } = await import('../src/brightdata-worker');
    const { job } = collectedJob();
    const run = jest.fn(async () => {});
    process.env.BRIGHTDATA_API_KEY = 'offline-fixture';
    await expect(executeJob({ ...job, status: 'collecting' }, store, { directory: dir, run, notify })).rejects.toThrow(/claim/i);
    expect(run).not.toHaveBeenCalled();
    expect(store.get(job.id)?.status).toBe('classifying');
  });

  test('rejects changed raw contents even if request and counts match after a failed attempt', async () => {
    const { executeJob } = await import('../src/brightdata-worker');
    const { job } = collectedJob();
    const run = jest.fn(async () => { throw new Error('offline failure'); });
    await executeJob(store.get(job.id)!, store, { directory: dir, run, notify });
    const rawPath = path.join(dir, job.runId + '_group_raw.json');
    const raw = JSON.parse(fs.readFileSync(rawPath, 'utf8'));
    fs.writeFileSync(rawPath, JSON.stringify({ ...raw, response: [{ post_id: 'fixture', content: 'changed' }] }));
    await executeJob(store.claimNext(retryTime())!, store, { directory: dir, run, notify });
    expect(run).toHaveBeenCalledTimes(1);
    expect(store.get(job.id)?.status).toBe('needs_review');
  });

  test.each(['stale', 'missing', 'malformed', 'wrong run', 'incomplete extraction', 'impossible unique counts', 'missing groups', 'group totals', 'impossible clusters', 'group dedup counts'])('does not complete from %s classifier report', async failure => {
    const { executeJob } = await import('../src/brightdata-worker');
    const { job } = collectedJob();
    const reportPath = path.join(dir, job.runId + '_ai_group_report.json');
    const report = {
      runId: job.runId + '_ai', totalRaw: 1, totalUniqueSupply: 1, totalUniqueDemand: 0,
      classificationCounts: { HOUSING_SUPPLY: 1, HOUSING_DEMAND: 0, HOUSING_ADJACENT: 0, IRRELEVANT: 0, UNCLASSIFIED: 0 },
      supplyStats: { supplyPosts: 1, repostClusters: 1, extractedClusters: 1 },
      demandStats: { demandPosts: 0, extracted: 0 }, reports: [groupReport()],
    };
    if (failure === 'stale') fs.writeFileSync(reportPath, JSON.stringify(report));
    const run = jest.fn(async () => {
      if (failure === 'malformed') fs.writeFileSync(reportPath, '{');
      if (failure === 'wrong run') fs.writeFileSync(reportPath, JSON.stringify({ ...report, runId: 'other' }));
      if (failure === 'incomplete extraction') fs.writeFileSync(reportPath, JSON.stringify({ ...report, supplyStats: { ...report.supplyStats, extractedClusters: 0 } }));
      if (failure === 'impossible unique counts') fs.writeFileSync(reportPath, JSON.stringify({ ...report, totalUniqueSupply: 999, totalUniqueDemand: 999 }));
      if (failure === 'missing groups') fs.writeFileSync(reportPath, JSON.stringify({ ...report, reports: [] }));
      if (failure === 'group totals') fs.writeFileSync(reportPath, JSON.stringify({ ...report, reports: [groupReport(0, 1)] }));
      if (failure === 'impossible clusters') fs.writeFileSync(reportPath, JSON.stringify({ ...report, supplyStats: { supplyPosts: 1, repostClusters: 2, extractedClusters: 2 } }));
      if (failure === 'group dedup counts') fs.writeFileSync(reportPath, JSON.stringify({ ...report, reports: [{ ...groupReport(), duplicateSupplyCount: 1 }] }));

    });
    store.recoverInterrupted();
    await executeJob(store.claimNext(retryTime())!, store, { directory: dir, run, notify });
    expect(store.get(job.id)?.status).toBe('needs_review');
    expect(store.claimNext(retryTime())).toBeNull();
    if (failure === 'stale') expect(run).not.toHaveBeenCalled();
  });

  test('does not rerun a classifier that may have committed before an interrupted worker', async () => {
    const { executeJob } = await import('../src/brightdata-worker');
    const { job } = collectedJob();
    const run = jest.fn(async () => {
      fs.writeFileSync(path.join(dir, job.runId + '_ai_group_report.json'), '{}');
      throw new Error('child interrupted after emitting report');
    });
    await executeJob(store.get(job.id)!, store, { directory: dir, run, notify });
    expect(store.get(job.id)?.status).toBe('needs_review');
    expect(store.claimNext(retryTime())).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
  });

  test('initial collection failure during classification retries with the original acquisition', async () => {
    const { executeJob } = await import('../src/brightdata-worker');
    const { job } = collectedJob();
    store.update(job.id, 'collecting');
    const quota = jest.spyOn(store.quota, 'assertAvailable').mockImplementation(() => undefined);
    process.env.BRIGHTDATA_API_KEY = 'offline-fixture';
    const run = jest.fn(async (script: string, _args: string[], vars: Record<string, string>) => {
      if (script === 'brightdata-batch-test') return;
      if (run.mock.calls.length === 2) throw new Error('classification failed before report');
      fs.writeFileSync(path.join(dir, vars.BRIGHTDATA_RUN_ID + '_group_report.json'), JSON.stringify({
        runId: vars.BRIGHTDATA_RUN_ID, totalRaw: 1, totalUniqueSupply: 0, totalUniqueDemand: 0,
        classificationCounts: { HOUSING_SUPPLY: 0, HOUSING_DEMAND: 0, HOUSING_ADJACENT: 0, IRRELEVANT: 1, UNCLASSIFIED: 0 },
        supplyStats: { supplyPosts: 0, repostClusters: 0, extractedClusters: 0 }, demandStats: { demandPosts: 0, extracted: 0 }, reports: [groupReport(0, 1)],
      }));
    });
    const ledger = readLedger();
    await executeJob(store.get(job.id)!, store, { directory: dir, run, notify });
    const first = store.get(job.id)!;
    expect(first).toMatchObject({ status: 'queued', classificationAttempts: 1, result: { sourceRunId: job.runId, rawDigest: expect.any(String), acquiredAt: expect.any(String) } });
    delete process.env.BRIGHTDATA_API_KEY;
    const failingNotify = jest.fn(async () => { throw new Error('offline notification failure'); });
    await executeJob(store.claimNext(retryTime())!, store, { directory: dir, run, notify: failingNotify });
    expect(run.mock.calls.map(([script]) => script)).toEqual(['brightdata-batch-test', 'brightdata-classify', 'brightdata-classify']);
    expect(quota).toHaveBeenCalledTimes(1);
    expect(store.get(job.id)).toMatchObject({ status: 'completed', classificationAttempts: 2, result: first.result });
    expect(readLedger()).toEqual(ledger);
  });

  test('confirmed empty acquisition can complete on restart without a classifier', async () => {
    const { executeJob } = await import('../src/brightdata-worker');
    const { job, result } = collectedJob();
    const db = new DatabaseSync(filename);
    try { db.exec('UPDATE brightdata_quota_requests SET records_received=0'); }
    finally { db.close(); }
    store.update(job.id, 'classifying', { result: { ...result, recordsReceived: 0 } });
    const rawPath = path.join(dir, job.runId + '_group_raw.json');
    const raw = JSON.parse(fs.readFileSync(rawPath, 'utf8'));
    fs.writeFileSync(rawPath, JSON.stringify({ ...raw, response: [] }));
    const summaryPath = path.join(dir, job.runId + '_summary.json');
    const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
    fs.writeFileSync(summaryPath, JSON.stringify({
      ...summary, recordsReceived: 0,
      results: [{ ...summary.results[0], status: 'no_records', recordsReceived: 0, recordsReturned: 0 }],
    }));
    store.recoverInterrupted();
    const run = jest.fn(async () => {});
    await executeJob(store.claimNext(retryTime())!, store, { directory: dir, run, notify });
    expect(run).not.toHaveBeenCalled();
    expect(store.get(job.id)).toMatchObject({ status: 'completed', result: { ...result, recordsReceived: 0, empty: true } });
  });
});

test.each(['HOUSING_SUPPLY', 'HOUSING_DEMAND'])('real scheduled classifier stops before report and ingestion on incomplete %s extraction', category => {
  const { job, result } = collectedJob();
  const db = new DatabaseSync(filename);
  try { db.exec('UPDATE brightdata_quota_requests SET records_received=2'); }
  finally { db.close(); }
  store.update(job.id, 'classifying', { result: { ...result, recordsReceived: 2 } });
  const rawPath = path.join(dir, job.runId + '_group_raw.json');
  const raw = JSON.parse(fs.readFileSync(rawPath, 'utf8'));
  fs.writeFileSync(rawPath, JSON.stringify({ ...raw, response: [
    { post_id: 'first', content: 'Apartment in Siem Reap for $300 per month', group_id: groupId, group_name: 'Fixture', group_url: url },
    { post_id: 'second', content: 'House in Siem Reap for $500 per month', group_id: groupId, group_name: 'Fixture', group_url: url },
  ] }));
  const preload = path.join(dir, 'offline.cjs');
  fs.writeFileSync(preload, `
    const Module = require('node:module');
    const fs = require('node:fs');
    const load = Module._load;
    global.fetch = async () => { throw new Error('Network forbidden in fixture'); };
    Module._load = function(request, parent, isMain) {
      if (parent?.filename?.endsWith('/scripts/brightdata-classify.ts')) {
        if (request === '../src/modules/ai') return {
          createAiRouter: () => ({ generateJson: async ({ userPrompt, systemPrompt }) => {
            const posts = JSON.parse(userPrompt);
            fs.appendFileSync(process.env.FIXTURE_AI_LOG, JSON.stringify(posts.map(({ id }) => id)) + '\\n');
            const items = systemPrompt.includes('Classify every post into exactly one category')
              ? posts.map(({ id }) => ({ id, class: process.env.FIXTURE_CATEGORY }))
              : (process.env.FIXTURE_RETRY === 'true' ? posts : posts.slice(0, 1)).map(({ id }) => ({ id, result: {} }));
            return { data: { items }, providerName: 'fixture', model: 'fixture', fallbackDepth: 0 };
          } }),
        };
        if (request === '../src/container') return { createContainer: () => ({
          ingestionService: { ingestBatch: async () => {
            fs.writeFileSync(process.env.FIXTURE_INGEST_MARKER, 'called');
            return { errors: [] };
          } },
        }) };
      }
      return load.apply(this, arguments);
    };
  `);
  const root = path.resolve(__dirname, '..');
  const runId = job.runId + '_ai';
  const marker = path.join(dir, 'ingest-called');
  const aiLog = path.join(dir, 'ai-calls.jsonl');
  const runClassifier = (retry = false) => spawnSync(process.execPath, [
    '-r', preload, '-r', require.resolve('ts-node/register/transpile-only'), path.join(root, 'scripts/brightdata-classify.ts'),
  ], { cwd: dir, encoding: 'utf8', timeout: 30000, env: {
    PATH: process.env.PATH, HOMEASY_CONFIG_PROFILE: 'discovery', NODE_ENV: 'test', POSTHOG_API_KEY: '',
    TS_NODE_PROJECT: path.join(root, 'tsconfig.json'), DATABASE_PATH: path.join(dir, 'ingest.sqlite'),
    BRIGHTDATA_CONTROL_DB: filename, BRIGHTDATA_CONTROL_JOB_ID: job.id, BRIGHTDATA_SOURCE_RUN_ID: job.runId,
    BRIGHTDATA_OUTPUT_DIR: dir, BRIGHTDATA_RUN_ID: runId, BRIGHTDATA_API_KEY: '', BRIGHTDATA_REPLAY_FILE: '',
    CLASSIFY_BATCH_DELAY_MS: '0', SUPPLY_BATCH_DELAY_MS: '0', FIXTURE_CATEGORY: category, FIXTURE_INGEST_MARKER: marker,
    FIXTURE_AI_LOG: aiLog, FIXTURE_RETRY: String(retry),
  } });
  const child = runClassifier();
  expect(child.error).toBeUndefined();
  expect({ status: child.status, report: fs.existsSync(path.join(dir, runId + '_group_report.json')),
    ingested: fs.existsSync(marker), error: child.stderr }).toEqual({
    status: 1, report: false, ingested: false, error: expect.stringMatching(/extraction incomplete/i),
  });
  const stage = category === 'HOUSING_SUPPLY' ? 'supply' : 'demand';
  const checkpoint = JSON.parse(fs.readFileSync(path.join(dir, runId + '_' + stage + '_progress.json'), 'utf8'));
  expect(checkpoint.value.map((entry: { id: string }) => entry.id)).toEqual(['first']);
  store.classificationFailed(job.id, 'offline extraction failure');
  expect(store.claimNext(new Date(Date.now() + 600000))).toMatchObject({ status: 'classifying', classificationAttempts: 2 });
  fs.writeFileSync(aiLog, '');
  const retry = runClassifier(true);
  expect(retry.error).toBeUndefined();
  expect({ status: retry.status, stderr: retry.stderr }).toEqual({ status: 0, stderr: expect.not.stringMatching(/Unexpected error/) });
  expect(fs.readFileSync(aiLog, 'utf8').trim()).toBe(JSON.stringify(['second']));
  expect(fs.existsSync(marker)).toBe(true);
  const report = JSON.parse(fs.readFileSync(path.join(dir, runId + '_group_report.json'), 'utf8'));
  expect(report).toMatchObject({ totalRaw: 2, classificationCounts: { [category]: 2 } });
  expect(report.reports).toHaveLength(1);
}, 40000);
