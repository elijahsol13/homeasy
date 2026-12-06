import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BrightDataJobStore } from '../src/services/brightdata-job-control';
import { BrightDataQuota, monthlyPeriod, scheduledWindows } from '../src/services/brightdata-quota';

const now = new Date('2026-12-04T06:00:00Z');
const proof = { month: '2026-12', accountRef: 'test-account', cap: 5000, used: 100, observedAt: now.toISOString(), evidenceRef: 'offline fixture', datasetId: 'gd_lz11l67o2cb3r0lkj3', maxCreditsPerRecord: 1, hardCapVerified: true, limitVerified: true, freeCapVerified: true, billingPeriodVerified: true } as const;
let dir: string;
let db: DatabaseSync;
let quota: BrightDataQuota;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-gate-c-')); db = new DatabaseSync(path.join(dir, 'control.sqlite')); quota = new BrightDataQuota(db); });
afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
const reserve = (id: string, cap = 20, date = now) => quota.reserve({ requestId: id, jobId: 'job', runId: 'run', groupUrl: 'https://www.facebook.com/groups/385053483002145', bucket: 'reserve', cap }, date);

test('fails closed without current provider cap, usage and dataset evidence', () => {
  expect(() => reserve('r1')).toThrow(/proof/i);
  expect(() => quota.recordProof({ ...proof, limitVerified: false }, now)).toThrow(/proof/i);
  expect(() => quota.recordProof({ ...proof, freeCapVerified: false }, now)).toThrow(/proof/i);
  expect(() => quota.recordProof({ ...proof, billingPeriodVerified: false }, now)).toThrow(/proof/i);
  quota.recordProof(proof, now);
  expect(() => reserve('r1', 20, new Date('2026-12-06T06:00:00Z'))).toThrow(/proof/i);
});
test('explicit local budget retains full reservations across the month without claiming a provider hard cap', () => {
  const baseline = { ...proof, accountingMode: 'local_reserved' as const, hardCapVerified: false };
  quota.recordProof(baseline, now);
  const later = new Date('2026-12-20T06:00:00Z');
  reserve('r1', 20, later);
  quota.finish('r1', 'completed', 3, 'snapshot', later);
  const reopened = new BrightDataQuota(db);
  expect(reopened.summary(proof.month, later)).toMatchObject({
    accountingMode: 'local_reserved', hardCapVerified: false, proofValid: true,
    providerUsed: 100, unaccountedCredits: 20, remaining: 4880,
  });
  expect(() => reserve('r2', 481, later)).toThrow(/allocation/i);
  expect(() => reserve('next', 20, new Date('2027-01-01T00:00:00Z'))).toThrow(/proof/i);
});
test('owner-approved local counting charges received rows, persists and rolls over automatically', () => {
  quota.recordProof({ ...proof, accountingMode: 'local_counted', hardCapVerified: false,
    limitVerified: false, freeCapVerified: false, billingPeriodVerified: false }, now);
  reserve('r1', 20);
  quota.finish('r1', 'completed', 3, 'snapshot', now);
  const reopened = new BrightDataQuota(db);
  expect(reopened.summary(proof.month, now)).toMatchObject({ accountingMode: 'local_counted',
    proofValid: true, providerUsed: null, localBaseline: 100, unaccountedCredits: 3, remaining: 4897,
    buckets: { reserve: { charged: 3, remaining: 497 } } });
  expect(reopened.request('r1')?.billed_credits).toBeNull();
  const next = new Date('2027-01-01T00:00:00Z');
  expect(reopened.summary('2027-01', next)).toMatchObject({ proofValid: true, remaining: 5000, unresolved: 0 });
  reserve('r2', 20, next);
  expect(() => reserve('r3', 20, new Date('2027-02-01T00:00:00Z'))).toThrow(/unresolved/i);
});

test('local budget still requires verified request limit, free cap and billing period', () => {
  const baseline = { ...proof, accountingMode: 'local_reserved' as const, hardCapVerified: false };
  for (const flag of ['limitVerified', 'freeCapVerified', 'billingPeriodVerified'] as const) {
    expect(() => quota.recordProof({ ...baseline, [flag]: false }, now)).toThrow(/proof/i);
  }
  expect(() => quota.recordProof({ ...baseline, hardCapVerified: true }, now)).toThrow(/proof/i);
  expect(() => quota.recordProof({ ...proof, hardCapVerified: false }, now)).toThrow(/proof/i);
  expect(() => reserve('r1')).toThrow(/proof/i);
});
test('reserves durably, blocks another POST while ambiguous and never reuses identity', () => {
  quota.recordProof(proof, now);
  reserve('r1');
  const reopened = new BrightDataQuota(db);
  expect(() => reopened.reserve({ requestId: 'r2', jobId: 'job', runId: 'run', groupUrl: 'g', bucket: 'reserve', cap: 20 }, now)).toThrow(/unresolved/i);
  quota.finish('r1', 'completed', 3, null, now);
  expect(() => reserve('r1')).toThrow(/already/i);
  expect(quota.summary('2026-12')).toMatchObject({ providerUsed: 100, unaccountedCredits: 20, remaining: 4880 });
});
test('reconciliation requires actual provider usage and retains actual bucket charge', () => {
  quota.recordProof(proof, now);
  reserve('r1'); quota.finish('r1', 'completed', 3, null, now);
  quota.recordProof({ ...proof, used: 103, observedAt: new Date(now.getTime()+1000).toISOString() }, new Date(now.getTime()+1000), [{ requestId: 'r1', credits: 3, evidenceRef: 'fixture request billing', finalBilling: true }]);
  expect(quota.summary('2026-12')).toMatchObject({ providerUsed: 103, unaccountedCredits: 0, remaining: 4897, buckets: { reserve: { charged: 3, remaining: 497 } } });
  expect(() => reserve('r2', 498, new Date(now.getTime()+1000))).toThrow(/allocation/i);
});
test('monthly reset uses Cambodia calendar and an unresolved request blocks across months', () => {
  expect(monthlyPeriod(new Date('2026-12-31T17:00:00Z'))).toBe('2027-01');
  quota.recordProof(proof, now); reserve('r1');
  const next = new Date('2027-01-01T00:00:00Z');
  quota.recordProof({ ...proof, month: '2027-01', used: 0, observedAt: next.toISOString() }, next);
  expect(() => reserve('r2', 20, next)).toThrow(/unresolved/i);
});
test.each(['completed', 'failed'] as const)('prior-month %s reservation stays blocked until final billing reconciliation', state => {
  const end = new Date('2026-12-31T16:59:00Z');
  const next = new Date('2026-12-31T17:01:00Z');
  const december = { ...proof, observedAt: end.toISOString() };
  quota.recordProof(december, end);
  reserve('old', 500, end);
  quota.recordProof({ ...proof, month: '2027-01', used: 0, observedAt: next.toISOString() }, next);
  quota.finish('old', state, 3, 'snapshot', next);
  expect(quota.summary('2027-01', next)).toMatchObject({ unaccountedCredits: 500, remaining: 4500, unresolved: 1 });
  expect(() => reserve('new', 20, next)).toThrow(/unresolved/i);
  const later = new Date(next.getTime()+1000);
  const finalSettlement = { requestId:'old', credits:3, evidenceRef:'final December invoice', finalBilling: true };
  quota.recordProof({ ...december, used: 103, observedAt: later.toISOString() }, later, [finalSettlement]);
  expect(quota.summary('2027-01', later)).toMatchObject({ unaccountedCredits: 0, remaining: 5000, unresolved: 0 });
  reserve('new', 20, later);
  expect(quota.summary('2026-12', later)).toMatchObject({ unaccountedCredits: 0, unresolved: 0 });
});

test.each([0, 3])('provisional observation cannot release a reservation for %i credits', credits => {
  quota.recordProof(proof, now);
  reserve('r1');
  quota.finish('r1', 'ambiguous', null, null, now);
  const later = new Date(now.getTime()+1000);
  const observation = { ...proof, used: proof.used+credits, observedAt: later.toISOString() };
  const settlement = { requestId:'r1', credits, evidenceRef:'fixture' };
  expect(() => quota.recordProof(observation, later, [settlement])).toThrow(/final|reconciliation/i);
  expect(quota.summary(proof.month, later)).toMatchObject({ unaccountedCredits: 20, unresolved: 1 });
  const finalSettlement = { ...settlement, finalBilling: true };
  quota.recordProof(observation, later, [finalSettlement]);
  expect(quota.summary(proof.month, later)).toMatchObject({ unaccountedCredits: 0, unresolved: 0 });
});

test('preserves actual over-limit exposure and accepts final above-cap billing', () => {
  quota.recordProof(proof, now);
  reserve('over', 20);
  expect(() => quota.finish('over', 'completed', 21, 'snapshot', now)).toThrow(/exceeded/i);
  expect(quota.summary(proof.month, now)).toMatchObject({ unaccountedCredits: 21, unresolved: 1 });
  const later = new Date(now.getTime()+1000);
  const finalSettlement = { requestId:'over', credits:21, evidenceRef:'final charge', finalBilling:true };
  quota.recordProof({ ...proof, used: 121, observedAt: later.toISOString() }, later, [finalSettlement]);
  expect(quota.request('over')).toMatchObject({ state:'over_limit', billed_credits:21, records_received:21 });
  expect(quota.summary(proof.month, later)).toMatchObject({ unaccountedCredits:0, unresolved:0, buckets:{ reserve:{ charged:21, remaining:479 } } });
  expect(quota.summary(proof.month, later)).toMatchObject({ proofValid:false, acquisitionBlocked:true });
  expect(() => reserve('new', 20, later)).toThrow(/proof|acquisition/i);
  const renewed = new Date(later.getTime()+1000);
  quota.recordProof({...proof, used:121, observedAt:renewed.toISOString()}, renewed);
  expect(() => reserve('new', 20, renewed)).toThrow(/proof|acquisition/i);
  const verified = new Date(renewed.getTime()+1000);
  const revalidatedProof = {...proof, used:121, observedAt:verified.toISOString(), acquisitionRevalidationRef:'fixture renewed dataset and billing verification'};
  quota.recordProof(revalidatedProof, verified);
  expect(new BrightDataQuota(db).summary(proof.month, verified)).toMatchObject({proofValid:true,acquisitionBlocked:false});
  reserve('new', 20, verified);
});
test.each(['completed','failed','ambiguous'] as const)('retains actual above-reservation billing for %s requests and fences acquisition', state => {
  quota.recordProof(proof, now);
  reserve('overcharge');
  quota.finish('overcharge', state, state === 'ambiguous' ? null : 20, null, now);
  const later = new Date(now.getTime()+1000);
  quota.recordProof({...proof, used:121, observedAt:later.toISOString()}, later,
    [{requestId:'overcharge',credits:21,evidenceRef:'fixture final charge',finalBilling:true}]);
  expect(quota.request('overcharge')).toMatchObject({billed_credits:21});
  expect(quota.summary(proof.month, later)).toMatchObject({unresolved:0,acquisitionBlocked:true,proofValid:false,buckets:{reserve:{charged:21}}});
  expect(() => reserve('new',20,later)).toThrow(/proof|acquisition/i);
  const next = new Date('2027-01-01T00:00:00Z');
  quota.recordProof({...proof,month:'2027-01',used:0,observedAt:next.toISOString()},next);
  expect(() => reserve('new',20,next)).toThrow(/proof|acquisition/i);
});
test('records provider consumption above the monthly free cap and denies new reservations', () => {
  quota.recordProof({...proof,used:5001},now);
  expect(quota.summary(proof.month,now)).toMatchObject({providerUsed:5001,remaining:0,proofValid:false,acquisitionBlocked:true});
  expect(() => reserve('new',1)).toThrow(/proof|acquisition|quota/i);
  expect(quota.openRequests()).toHaveLength(0);
});
test('requires distinct acquisition evidence after a subsequent incident', () => {
  quota.recordProof(proof, now);
  const settleOvercharge = (id: string, start: Date, used: number) => {
    reserve(id, 20, start);
    quota.finish(id, 'completed', 20, null, start);
    const settled = new Date(start.getTime()+1000);
    quota.recordProof({...proof, used, observedAt:settled.toISOString()}, settled,
      [{requestId:id, credits:21, evidenceRef:`final charge ${id}`, finalBilling:true}]);
    return new Date(settled.getTime()+1000);
  };
  const first = settleOvercharge('first', now, 121);
  const reference = 'fixture first incident investigation';
  quota.recordProof({...proof, used:121, observedAt:first.toISOString(), acquisitionRevalidationRef:reference}, first);
  const second = settleOvercharge('second', first, 142);
  expect(() => quota.recordProof({...proof, used:142, observedAt:second.toISOString(), acquisitionRevalidationRef:` ${reference} `}, second)).toThrow(/revalidation/i);
  expect(quota.summary(proof.month, second)).toMatchObject({acquisitionBlocked:true,proofValid:false});
  quota.recordProof({...proof, used:142, observedAt:second.toISOString(), acquisitionRevalidationRef:'fixture second incident investigation'}, second);
  expect(quota.summary(proof.month, second)).toMatchObject({acquisitionBlocked:false,proofValid:true});
});
test('schedule uses morning and evening primary and rotates daytime buckets within monthly allocation', () => {
  const windows = Array.from({ length: 31 }, (_, i) => scheduledWindows(new Date(Date.UTC(2026, 11, i+1, 12)))).flat();
  expect(windows).toHaveLength(93);
  expect(windows.slice(0,3).map(w => w.bucket)).toEqual(['primary','secondary','primary']);
  expect(windows[4].bucket).toBe('community');
  expect(windows[0].phase).toBe('calibration'); expect(windows[21].phase).toBe('regular');
  for (const [bucket, limit] of Object.entries({primary:3000,secondary:750,community:750})) {
    expect(windows.filter(w => w.bucket === bucket).reduce((n,w)=>n+w.budget,0)).toBeLessThanOrEqual(limit);
  }
});

test('durable schedule does not duplicate jobs after restart and records blocked or missed windows', () => {
  const filename = path.join(dir, 'jobs.sqlite');
  const store = new BrightDataJobStore(filename);
  store.scheduleTick(now);
  expect(store.scheduleRows()).toEqual(expect.arrayContaining([
    expect.objectContaining({ hour: 9, status: 'missed' }),
    expect.objectContaining({ hour: 13, status: 'blocked' }),
  ]));
  store.quota.recordProof(proof, now);
  store.scheduleTick(now);
  const job = store.claimNext(now);
  expect(job).toMatchObject({ bucket: 'community', groupCount: 1 });
  expect(store.isScheduledJob(job!.id)).toBe(true);
  store.close();
  const restarted = new BrightDataJobStore(filename);
  restarted.scheduleTick(now);
  expect(restarted.scheduleRows().filter(row => row.status === 'queued')).toHaveLength(1);
  expect(restarted.claimNext(now)).toBeNull();
  restarted.update(job!.id, 'classifying', { result: { sourceRunId: job!.runId, acquiredAt: now.toISOString(), recordsReceived: 1 } });
  restarted.update(job!.id, 'failed', { error: 'fixture processing failure' });
  expect(restarted.get(job!.id)?.result).toEqual({ sourceRunId: job!.runId, acquiredAt: now.toISOString(), recordsReceived: 1 });
  restarted.close();
});

test('manual batch submission without a claimed job makes no provider call', async () => {
  const previousArgv = process.argv;
  const oldJob = process.env.BRIGHTDATA_CONTROL_JOB_ID;
  const originalFetch = globalThis.fetch;
  const mock = jest.fn(async () => { throw new Error('unexpected request'); });
  globalThis.fetch = mock as typeof fetch;
  try {
    delete process.env.BRIGHTDATA_CONTROL_JOB_ID;
    process.argv = ['node','batch','--full','--submit'];
    const { runBrightDataBatch } = await import('../scripts/brightdata-batch-test');
    await expect(runBrightDataBatch()).rejects.toThrow(/controlled|claimed/i);
    expect(mock).not.toHaveBeenCalled();
  } finally {
    process.argv = previousArgv;
    if (oldJob !== undefined) process.env.BRIGHTDATA_CONTROL_JOB_ID = oldJob;
    globalThis.fetch = originalFetch;
  }
});

test('provider reconciliation can follow a previously recorded usage observation', () => {
  quota.recordProof(proof, now);
  reserve('r1');
  quota.finish('r1', 'completed', 3, null, now);
  const later = new Date(now.getTime()+1000);
  const observed = { ...proof, used: 103, observedAt: later.toISOString() };
  quota.recordProof(observed, later);
  quota.recordProof(observed, later, [{ requestId: 'r1', credits: 3, evidenceRef: 'fixture request billing', finalBilling: true }]);
  expect(quota.summary('2026-12', later)).toMatchObject({ providerUsed: 103, unaccountedCredits: 0 });
});

test('the same provider usage increment cannot settle two later reservations', () => {
  quota.recordProof({...proof, used:0}, now);
  const baseline = new Date(now.getTime()+1000);
  quota.recordProof({...proof, observedAt:baseline.toISOString()}, baseline);
  reserve('a',20,baseline); quota.finish('a','completed',10,null,baseline);
  reserve('b',20,baseline); quota.finish('b','completed',10,null,baseline);
  const observed = new Date(now.getTime()+2000);
  const latest = {...proof,used:110,observedAt:observed.toISOString()};
  const a = {requestId:'a',credits:10,evidenceRef:'fixture a', finalBilling: true};
  const b = {requestId:'b',credits:10,evidenceRef:'fixture b', finalBilling: true};
  expect(() => quota.recordProof(latest,observed,[a,b])).toThrow(/usage/i);
  quota.recordProof(latest,observed,[a]);
  expect(() => quota.recordProof(latest,observed,[b])).toThrow(/usage/i);
  expect(quota.summary(proof.month,observed)).toMatchObject({unaccountedCredits:20,remaining:4870});
  const next = new Date(now.getTime()+3000);
  quota.recordProof({...latest,used:120,observedAt:next.toISOString()},next,[b]);
  expect(quota.summary(proof.month,next)).toMatchObject({unaccountedCredits:0,remaining:4880});
});

test('rejects impossible calendar dates in incoming and stored provider proof', () => {
  const march = new Date('2026-03-02T06:00:00Z');
  const invalid = {...proof,month:'2026-03',observedAt:'2026-02-30T06:00:00Z'};
  expect(() => quota.recordProof(invalid,march)).toThrow(/proof/i);
  quota.recordProof(proof,now);
  db.prepare('UPDATE brightdata_quota_observations SET observed_at=?').run('2026-11-31T06:00:00Z');
  expect(() => quota.recordProof({...proof,observedAt:new Date(now.getTime()+1000).toISOString()},new Date(now.getTime()+1000))).toThrow(/timestamp/i);
});

test('expired queued schedule is cancelled before claim', () => {
  const store = new BrightDataJobStore(path.join(dir, 'jobs.sqlite'));
  try {
    store.quota.recordProof(proof, now);
    store.scheduleTick(now);
    expect(store.claimNext(new Date(now.getTime()+3600000))).toBeNull();
    expect(store.scheduleRows()).toEqual(expect.arrayContaining([expect.objectContaining({hour:13,job_status:'cancelled'})]));
  } finally { store.close(); }
});

describe('controlled collection with offline provider fixtures', () => {
  const groupId = '385053483002145';
  let store: BrightDataJobStore;
  let job: ReturnType<BrightDataJobStore['enqueue']>;
  let originalEnv: NodeJS.ProcessEnv;
  let originalArgv: string[];
  let batch: typeof import('../scripts/brightdata-batch-test');
  let mock: jest.Mock;
  let originalFetch: typeof fetch;

  function configureJob(groupIds: string[], dbName = 'jobs.sqlite') {
    const filename = path.join(dir, dbName);
    store = new BrightDataJobStore(filename);
    const current = new Date();
    store.quota.recordProof({ ...proof, month: monthlyPeriod(current), observedAt: current.toISOString() }, current);
    const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Phnom_Penh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(current);
    const budget = 2 * groupIds.length;
    job = store.enqueue({ scope:'top3', budget, startDate:day, endDate:day, groupIds, groupCount:groupIds.length, perGroupLimit:2, maxRequests:groupIds.length }, 1, 1, 'fixture');
    store.claimNext();
    Object.assign(process.env, {
      BRIGHTDATA_CONTROL_DB:filename, BRIGHTDATA_CONTROL_JOB_ID:job.id,
      BRIGHTDATA_RUN_ID:job.runId, BRIGHTDATA_OUTPUT_DIR:dir, BRIGHTDATA_API_KEY:'offline',
      BRIGHTDATA_START_DATE:day, BRIGHTDATA_END_DATE:day, BRIGHTDATA_RECORD_BUDGET:String(budget),
      BRIGHTDATA_PER_GROUP_LIMIT:'2', BRIGHTDATA_STRICT_BUDGET:'true', BRIGHTDATA_PILOT:'false',
    });
    process.argv = ['node','batch','--full','--submit','--group-ids='+groupIds.join(',')];
    jest.isolateModules(() => { batch = require('../scripts/brightdata-batch-test'); });
  }

  beforeEach(() => {
    originalEnv = { ...process.env };
    originalArgv = process.argv;
    originalFetch = globalThis.fetch;
    mock = jest.fn(async () => { throw new Error('unconfigured mock'); });
    globalThis.fetch = mock as typeof fetch;
    configureJob([groupId]);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
    process.argv = originalArgv;
    store.close();
  });

  test('reserves before POST, stores raw response and rejects replay', async () => {
    mock.mockImplementation(async (_url, options) => {
      expect(options.method).toBe('POST');
      expect(store.quota.openRequests()).toEqual([expect.objectContaining({job_id:job.id,state:'reserved',cap:2})]);
      return new Response(JSON.stringify([{post_id:'fixture',content:'test'}]), {status:200});
    });
    await batch.runBrightDataBatch();
    expect(mock).toHaveBeenCalledTimes(1);
    expect(store.quota.openRequests()).toHaveLength(0);
    const summary = JSON.parse(fs.readFileSync(path.join(dir,job.runId+'_summary.json'),'utf8'));
    expect(summary).toMatchObject({recordsReceived:1,stopReason:null});
    await batch.runBrightDataBatch();
    expect(mock).toHaveBeenCalledTimes(1);
  });

  test('transport ambiguity survives restart and prevents any repeat POST', async () => {
    mock.mockRejectedValue(new Error('offline transport error'));
    await batch.runBrightDataBatch();
    expect(mock).toHaveBeenCalledTimes(1);
    expect(store.quota.openRequests()).toEqual([expect.objectContaining({state:'ambiguous'})]);
    await expect(batch.runBrightDataBatch()).rejects.toThrow(/unresolved/i);
    expect(mock).toHaveBeenCalledTimes(1);
  });

  test('accepted snapshot recovery makes GET only and closes durable reservation', async () => {
    mock.mockResolvedValueOnce(new Response(JSON.stringify({snapshot_id:'sd_test'}), {status:202}));
    mock.mockResolvedValueOnce(new Response('{}', {status:503}));
    await batch.runBrightDataBatch();
    expect(store.quota.openRequests()).toEqual([expect.objectContaining({state:'accepted',snapshot_id:'sd_test'})]);
    mock.mockClear();
    await batch.recoverControlledSnapshots(store, dir);
    expect(mock).not.toHaveBeenCalled();
    store.recoverInterrupted();
    mock.mockResolvedValueOnce(new Response(JSON.stringify({status:'ready'}), {status:200}));
    mock.mockResolvedValueOnce(new Response(JSON.stringify([]), {status:200}));
    await batch.recoverControlledSnapshots(store, dir);
    expect(mock).toHaveBeenCalledTimes(2);
    expect(mock.mock.calls.every(([,options]) => options?.method !== 'POST')).toBe(true);
    expect(store.quota.openRequests()).toHaveLength(0);
    expect(store.quota.summary(monthlyPeriod()).unaccountedCredits).toBe(2);
  });

  test.each([[{post_id:'valid',content:'fixture'},{error:'provider row failure'}], [{error:'provider row failure'}]])('fresh provider error rows preserve raw counts and stop collection (%j)', async (...records) => {
    mock.mockResolvedValue(new Response(JSON.stringify(records), {status:200}));
    await batch.runBrightDataBatch();
    const summary = JSON.parse(fs.readFileSync(path.join(dir,job.runId+'_summary.json'),'utf8'));
    expect(summary).toMatchObject({recordsReceived:records.length,stopReason:expect.stringContaining('api_error')});
    expect(summary.results[0]).toMatchObject({status:'api_error',recordsReceived:records.length});
    const ledger = new DatabaseSync(process.env.BRIGHTDATA_CONTROL_DB!, {readOnly:true});
    try {
      expect(ledger.prepare('SELECT state,records_received,billed_credits FROM brightdata_quota_requests').get())
        .toMatchObject({state:'failed',records_received:records.length,billed_credits:null});
    } finally { ledger.close(); }
    expect(store.quota.summary(monthlyPeriod()).unaccountedCredits).toBe(2);
    await batch.runBrightDataBatch();
    expect(mock).toHaveBeenCalledTimes(1);
  });

  test('recovered mixed response preserves full raw count and never replays a paid POST', async () => {
    mock.mockResolvedValueOnce(new Response(JSON.stringify({snapshot_id:'sd_mixed'}), {status:202}));
    mock.mockResolvedValueOnce(new Response('{}', {status:503}));
    await batch.runBrightDataBatch();
    store.recoverInterrupted();
    mock.mockClear();
    mock.mockResolvedValueOnce(new Response(JSON.stringify({status:'ready'}), {status:200}));
    mock.mockResolvedValueOnce(new Response(JSON.stringify([{post_id:'valid',content:'fixture'},{error:'provider row failure'}]), {status:200}));
    await batch.recoverControlledSnapshots(store, dir);
    const ledger = new DatabaseSync(process.env.BRIGHTDATA_CONTROL_DB!, {readOnly:true});
    try {
      expect(ledger.prepare('SELECT state,records_received,billed_credits FROM brightdata_quota_requests').get())
        .toMatchObject({state:'failed',records_received:2,billed_credits:null});
    } finally { ledger.close(); }
    expect(store.quota.openRequests()).toHaveLength(0);
    expect(store.quota.summary(monthlyPeriod()).unaccountedCredits).toBe(2);
    expect(mock).toHaveBeenCalledTimes(2);
    expect(mock.mock.calls.every(([,options]) => options?.method !== 'POST')).toBe(true);
  });

  test.each([200, 202])('mixed HTTP %i response stops a multi-group job before a second POST', async status => {
    store.close();
    configureJob([groupId,'201561753758474'], 'multiple.sqlite');
    const records = [{post_id:'valid',content:'fixture'},{error:'provider row failure'}];
    if (status === 202) {
      mock.mockResolvedValueOnce(new Response(JSON.stringify({snapshot_id:'sd_multi'}), {status:202}));
      mock.mockResolvedValueOnce(new Response(JSON.stringify({status:'ready'}), {status:200}));
    }
    mock.mockResolvedValueOnce(new Response(JSON.stringify(records), {status:200}));
    await batch.runBrightDataBatch();
    expect(mock.mock.calls.filter(([,options]) => options?.method === 'POST')).toHaveLength(1);
    const summary = JSON.parse(fs.readFileSync(path.join(dir,job.runId+'_summary.json'),'utf8'));
    expect(summary).toMatchObject({recordsReceived:2, stopReason:expect.stringContaining('api_error')});
    expect(summary.results).toHaveLength(1);
    const raw = fs.readdirSync(dir).filter(name => name.startsWith(job.runId) && name.endsWith('_raw.json'));
    expect(raw).toHaveLength(1);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, raw[0]), 'utf8'));
    expect(saved.records ?? saved.response).toEqual(records);
    expect(store.quota.request(saved.requestId)).toMatchObject({state:'failed', records_received:2, billed_credits:null});
  });

  test('recovers a saved mixed array after interruption without accessing the provider', async () => {
    mock.mockResolvedValueOnce(new Response(JSON.stringify({snapshot_id:'sd_saved'}), {status:202}));
    mock.mockResolvedValueOnce(new Response('{}', {status:503}));
    await batch.runBrightDataBatch();
    const raw = fs.readdirSync(dir).find(name => name.startsWith(job.runId) && name.endsWith('_raw.json'))!;
    const filename = path.join(dir,raw);
    const saved = JSON.parse(fs.readFileSync(filename, 'utf8'));
    saved.records = [{post_id:'valid',content:'fixture'}, {error:'provider row failure'}];
    fs.writeFileSync(filename, JSON.stringify(saved));
    const before = fs.readFileSync(filename);
    store.recoverInterrupted();
    mock.mockClear();
    await batch.recoverControlledSnapshots(store,dir);
    expect(mock).not.toHaveBeenCalled();
    expect(store.quota.request(saved.requestId)).toMatchObject({state:'failed', records_received:2, billed_credits:null});
    expect(fs.readFileSync(filename)).toEqual(before);
  });

  test('an error response carrying a snapshot-like value remains ambiguous', async () => {
    mock.mockResolvedValue(new Response(JSON.stringify({snapshot_id:'sd_error'}), {status:503}));
    await batch.runBrightDataBatch();
    store.recoverInterrupted();
    mock.mockClear();
    await batch.recoverControlledSnapshots(store, dir);
    expect(mock).not.toHaveBeenCalled();
    expect(store.quota.openRequests()).toEqual([expect.objectContaining({state:'ambiguous',snapshot_id:null})]);
  });

  test('cannot reconcile an in-flight reservation while its job is collecting', async () => {
    mock.mockImplementation(async () => {
      const row = store.quota.openRequests()[0];
      const current = new Date();
      expect(() => store.quota.recordProof({ ...proof, month:monthlyPeriod(current), observedAt:current.toISOString() }, current,
        [{requestId:row.request_id, credits:0, evidenceRef:'offline fixture', finalBilling:true}])).toThrow(/reconciliation/i);
      return new Response('[]', {status:200});
    });
    await batch.runBrightDataBatch();
    expect(store.quota.openRequests()).toHaveLength(0);
    expect(store.quota.summary(monthlyPeriod()).unaccountedCredits).toBe(2);
  });

  test.each([200, 202])('provider exceeding the reservation (HTTP %i) reports actual count and blocks further POST', async status => {
    const records = [{post_id:'a'},{post_id:'b'},{post_id:'c'}];
    if (status === 202) {
      mock.mockResolvedValueOnce(new Response(JSON.stringify({snapshot_id:'sd_over'}), {status:202}));
      mock.mockResolvedValueOnce(new Response(JSON.stringify({status:'ready'}), {status:200}));
    }
    mock.mockResolvedValueOnce(new Response(JSON.stringify(records), {status:200}));
    await batch.runBrightDataBatch();
    const calls = status === 202 ? 3 : 1;
    expect(mock).toHaveBeenCalledTimes(calls);
    const summary = JSON.parse(fs.readFileSync(path.join(dir,job.runId+'_summary.json'),'utf8'));
    expect(summary).toMatchObject({recordsReceived:3, stopReason:expect.stringContaining('3 records')});
    expect(summary.results[0]).toMatchObject({recordsReceived:3, httpStatus:status, status:'api_error'});
    expect(store.quota.summary(monthlyPeriod()).unresolved).toBe(1);
    await expect(batch.runBrightDataBatch()).rejects.toThrow(/unresolved/i);
    expect(mock).toHaveBeenCalledTimes(calls);
  });

  test('closes reviewed over-limit job only after final reconciliation without replaying POST', async () => {
    const records = [{post_id:'a'}, {post_id:'b'}, {post_id:'c'}];
    mock.mockResolvedValue(new Response(JSON.stringify(records), {status:200}));
    await batch.runBrightDataBatch();
    const raw = fs.readdirSync(dir).filter(name => name.startsWith(job.runId) && name.endsWith('_raw.json'));
    expect(raw).toHaveLength(1);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, raw[0]), 'utf8'));
    expect(saved.records ?? saved.response).toEqual(records);
    const row = store.quota.request(saved.requestId)!;
    expect(row).toMatchObject({ state:'over_limit', records_received:3, cap:2 });
    store.recoverInterrupted();
    expect(store.get(job.id)?.status).toBe('needs_review');
    expect(() => store.closeReviewed(job.id, 'offline review')).toThrow(/reservations/i);
    const later = new Date(Date.now()+1000);
    store.quota.recordProof({ ...proof, month:monthlyPeriod(later), used:103, observedAt:later.toISOString() }, later,
      [{requestId:row.request_id, credits:3, evidenceRef:'offline final charge', finalBilling:true}]);
    store.closeReviewed(job.id, 'offline review');
    expect(store.get(job.id)?.status).toBe('failed');
    expect(store.quota.request(row.request_id)).toMatchObject({state:'over_limit', billed_credits:3, records_received:3});
    await expect(batch.runBrightDataBatch()).rejects.toThrow(/claimed/i);
    expect(mock).toHaveBeenCalledTimes(1);
  });

  test('cancelled job is rejected before provider submission', async () => {
    store.requestCancel(job.id);
    await expect(batch.runBrightDataBatch()).rejects.toThrow(/claimed/i);
    expect(mock).not.toHaveBeenCalled();
  });
});

test('reconcile a previous month only with request-level evidence and final provider usage', () => {
  quota.recordProof(proof, now);
  reserve('old');
  quota.finish('old', 'ambiguous', null, null, now);
  const next = new Date('2027-01-01T01:00:00Z');
  const history = { ...proof, used: 103, observedAt: next.toISOString(), evidenceRef: 'closed-month fixture' };
  expect(() => quota.recordProof(history, next, [{ requestId:'old', credits:3, evidenceRef:'' }])).toThrow(/reconciliation/i);
  quota.recordProof(history, next, [{ requestId:'old', credits:3, evidenceRef:'closed-month request fixture', finalBilling: true }]);
  expect(quota.summary('2026-12', next)).toMatchObject({proofValid:false,unresolved:0,unaccountedCredits:0});
  expect(() => reserve('new', 20, next)).toThrow(/proof/i);
});
