import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BrightDataQuota, BRIGHTDATA_DATASET_ID } from '../src/services/brightdata-quota';
import { runBrightDataQuotaCommand } from '../src/brightdata-quota-cli';

const now = new Date('2026-12-04T06:00:00Z');
const proof = {
  month: '2026-12', accountRef: 'test-account', cap: 5000, used: 100,
  observedAt: now.toISOString(), evidenceRef: 'fixture provider statement', datasetId: BRIGHTDATA_DATASET_ID,
  maxCreditsPerRecord: 1, hardCapVerified: true, limitVerified: true,
  freeCapVerified: true, billingPeriodVerified: true,
};

let dir: string;
let dbPath: string;
let evidencePath: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-quota-cli-'));
  dbPath = path.join(dir, 'control.sqlite');
  evidencePath = path.join(dir, 'proof.json');
  const db = new DatabaseSync(dbPath);
  new BrightDataQuota(db);
  db.close();
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test('requires an explicit existing control database and does not create it', () => {
  const missing = path.join(dir, 'missing.sqlite');
  expect(() => runBrightDataQuotaCommand(['status', missing], now)).toThrow();
  expect(fs.existsSync(missing)).toBe(false);
});

test('records an operator evidence file and reports actual usage and unsettled request IDs', () => {
  fs.writeFileSync(evidencePath, JSON.stringify({ proof, settlements: [] }));
  expect(runBrightDataQuotaCommand(['record', dbPath, evidencePath], now).summary.providerUsed).toBe(100);
  const db = new DatabaseSync(dbPath);
  const quota = new BrightDataQuota(db);
  quota.reserve({ requestId: 'r1', jobId: 'job', runId: 'run', groupUrl: 'https://www.facebook.com/groups/123', bucket: 'primary', cap: 20 }, now);
  quota.finish('r1', 'completed', 3, 'snapshot', now);
  db.close();
  const before = fs.readFileSync(dbPath);
  const report = runBrightDataQuotaCommand(['status', dbPath, '2026-12'], now);
  expect(report.summary.unaccountedCredits).toBe(20);
  expect(report.requests).toEqual([expect.objectContaining({ request_id: 'r1', cap: 20, records_received: 3, snapshot_id: 'snapshot' })]);
  expect(fs.readFileSync(dbPath)).toEqual(before);
  const later = new Date(now.getTime() + 1000);
  fs.writeFileSync(evidencePath, JSON.stringify({ proof: { ...proof, used: 103, observedAt: later.toISOString() }, settlements: [{ requestId: 'r1', credits: 3, evidenceRef: 'fixture actual charge', finalBilling: true }] }));
  const settled = runBrightDataQuotaCommand(['record', dbPath, evidencePath], later);
  expect(settled.summary.buckets.primary.charged).toBe(3);
  expect(settled.requests).toEqual([]);
});

test('rejects malformed or unverified evidence without recording quota', () => {
  fs.writeFileSync(evidencePath, JSON.stringify({ proof: { ...proof, hardCapVerified: false } }));
  expect(() => runBrightDataQuotaCommand(['record', dbPath, evidencePath], now)).toThrow(/proof/i);
  expect(runBrightDataQuotaCommand(['status', dbPath], now).summary.providerUsed).toBeNull();
  fs.writeFileSync(evidencePath, JSON.stringify({ proof, settlements: [null] }));
  expect(() => runBrightDataQuotaCommand(['record', dbPath, evidencePath], now)).toThrow(/evidence/i);
  expect(runBrightDataQuotaCommand(['status', dbPath], now).summary.providerUsed).toBeNull();
});

test('CLI retains acquisition incident through billing settlement and requires explicit fresh evidence', () => {
  const db = new DatabaseSync(dbPath);
  const quota = new BrightDataQuota(db);
  quota.recordProof(proof, now);
  quota.reserve({requestId:'over',jobId:'job',runId:'run',groupUrl:'group',bucket:'primary',cap:20},now);
  quota.finish('over','completed',20,'snapshot',now);
  db.close();
  const later = new Date(now.getTime()+1000);
  fs.writeFileSync(evidencePath,JSON.stringify({proof:{...proof,used:121,observedAt:later.toISOString()},
    settlements:[{requestId:'over',credits:21,evidenceRef:'fixture final charge',finalBilling:true}]}));
  expect(runBrightDataQuotaCommand(['record',dbPath,evidencePath],later).summary).toMatchObject({acquisitionBlocked:true,proofValid:false,unresolved:0});
  const before = fs.readFileSync(dbPath);
  expect(runBrightDataQuotaCommand(['status',dbPath],later).summary.acquisitionBlocked).toBe(true);
  expect(fs.readFileSync(dbPath)).toEqual(before);
  fs.writeFileSync(evidencePath,JSON.stringify({proof:{...proof,used:121,observedAt:later.toISOString(),acquisitionRevalidationRef:'fixture revalidation'}}));
  expect(()=>runBrightDataQuotaCommand(['record',dbPath,evidencePath],later)).toThrow(/revalidation/i);
  const verified = new Date(later.getTime()+1000);
  fs.writeFileSync(evidencePath,JSON.stringify({proof:{...proof,used:121,observedAt:verified.toISOString(),acquisitionRevalidationRef:'fixture fresh limit and billing evidence'}}));
  expect(runBrightDataQuotaCommand(['record',dbPath,evidencePath],verified).summary).toMatchObject({acquisitionBlocked:false,proofValid:true});
});

test.each([undefined, false])('rejects provisional settlement with finalBilling=%s and retains exposure', finalBilling => {
  const db = new DatabaseSync(dbPath);
  const quota = new BrightDataQuota(db);
  quota.recordProof(proof, now);
  quota.reserve({requestId:'r1', jobId:'job', runId:'run', groupUrl:'group', bucket:'primary', cap:20}, now);
  quota.finish('r1', 'completed', 3, null, now);
  db.close();
  const later = new Date(now.getTime()+1000);
  fs.writeFileSync(evidencePath, JSON.stringify({proof:{...proof, used:103, observedAt:later.toISOString()},
    settlements:[{requestId:'r1', credits:3, evidenceRef:'fixture provisional charge', finalBilling}]}));
  expect(() => runBrightDataQuotaCommand(['record', dbPath, evidencePath], later)).toThrow(/final|reconciliation/i);
  const status = runBrightDataQuotaCommand(['status', dbPath], later);
  expect(status.summary).toMatchObject({providerUsed:100, unaccountedCredits:20, remaining:4880});
  expect(status.requests).toEqual([expect.objectContaining({request_id:'r1', records_received:3})]);
});

test('reports outstanding prior-month exposure and excludes future-month rows in historical status', () => {
  const db = new DatabaseSync(dbPath);
  const quota = new BrightDataQuota(db);
  const end = new Date('2026-12-31T16:59:00Z');
  const next = new Date('2026-12-31T17:01:00Z');
  quota.recordProof({...proof, observedAt:end.toISOString()}, end);
  quota.reserve({requestId:'old', jobId:'job', runId:'run', groupUrl:'group', bucket:'primary', cap:20}, end);
  quota.finish('old', 'completed', 3, null, end);
  quota.recordProof({...proof, month:'2027-01', used:0, observedAt:next.toISOString()}, next);
  const current = runBrightDataQuotaCommand(['status', dbPath], next);
  expect(current.summary).toMatchObject({unaccountedCredits:20, remaining:4980, unresolved:1});
  expect(current.unresolvedMonths).toEqual([{month:'2026-12', count:1}]);
  expect(current.requests).toEqual([expect.objectContaining({request_id:'old', month:'2026-12'})]);
  const later = new Date(next.getTime()+1000);
  quota.recordProof({...proof, used:103, observedAt:later.toISOString()}, later,
    [{requestId:'old', credits:3, evidenceRef:'fixture final December charge', finalBilling:true}]);
  quota.reserve({requestId:'new', jobId:'new-job', runId:'new-run', groupUrl:'group', bucket:'primary', cap:10}, later);
  db.close();
  const before = fs.readFileSync(dbPath);
  const historical = runBrightDataQuotaCommand(['status', dbPath, '2026-12'], later);
  expect(historical.summary).toMatchObject({providerUsed:103, unaccountedCredits:0, unresolved:0});
  expect(historical.requests).toEqual([]);
  expect(historical.unresolvedMonths).toEqual([]);
  expect(runBrightDataQuotaCommand(['status', dbPath], later).requests).toEqual([expect.objectContaining({request_id:'new'})]);
  expect(fs.readFileSync(dbPath)).toEqual(before);
});

test('reads a legacy ledger without writes and accepts local accounting after migration on record', () => {
  const db = new DatabaseSync(dbPath);
  new BrightDataQuota(db).recordProof(proof, now);
  db.exec('ALTER TABLE brightdata_quota_months DROP COLUMN accounting_mode');
  db.close();
  const before = fs.readFileSync(dbPath);
  expect(runBrightDataQuotaCommand(['status',dbPath],now).summary).toMatchObject({accountingMode:'provider',providerUsed:100});
  expect(fs.readFileSync(dbPath)).toEqual(before);
  const later = new Date(now.getTime()+1000);
  fs.writeFileSync(evidencePath,JSON.stringify({proof:{...proof,accountingMode:'local_reserved',hardCapVerified:false,observedAt:later.toISOString()}}));
  expect(runBrightDataQuotaCommand(['record',dbPath,evidencePath],later).summary).toMatchObject({accountingMode:'local_reserved',hardCapVerified:false,remaining:4900});
  expect(runBrightDataQuotaCommand(['status',dbPath],new Date(later.getTime()+2*86400000)).summary.proofValid).toBe(true);
});

test('ordinary proof refresh preserves a legacy over-cap incident and requires explicit revalidation', () => {
  const db = new DatabaseSync(dbPath);
  new BrightDataQuota(db).recordProof({...proof,cap:4000,used:4001}, now);
  db.exec('DROP TABLE brightdata_quota_observations');
  db.close();
  const before = fs.readFileSync(dbPath);
  expect(runBrightDataQuotaCommand(['status',dbPath],now).summary).toMatchObject({acquisitionBlocked:true,proofValid:false});
  expect(fs.readFileSync(dbPath)).toEqual(before);
  const later = new Date(now.getTime()+1000);
  fs.writeFileSync(evidencePath,JSON.stringify({proof:{...proof,used:4001,observedAt:later.toISOString()}}));
  expect(runBrightDataQuotaCommand(['record',dbPath,evidencePath],later).summary).toMatchObject({acquisitionBlocked:true,proofValid:false});
  const reopened = new DatabaseSync(dbPath);
  try {
    expect(reopened.prepare('SELECT provider_cap,provider_used FROM brightdata_quota_observations WHERE month=? AND observed_at=?').get(proof.month,now.toISOString())).toMatchObject({provider_cap:4000,provider_used:4001});
    expect(() => new BrightDataQuota(reopened).assertAvailable('primary',20,later)).toThrow(/acquisition/i);
  } finally { reopened.close(); }
  const verified = new Date(later.getTime()+1000);
  fs.writeFileSync(evidencePath,JSON.stringify({proof:{...proof,used:4001,observedAt:verified.toISOString(),acquisitionRevalidationRef:'fixture legacy incident investigation'}}));
  expect(runBrightDataQuotaCommand(['record',dbPath,evidencePath],verified).summary).toMatchObject({acquisitionBlocked:false,proofValid:true});
});

test('does not reconcile pre-reservation usage hidden behind a legacy timezone offset', () => {
  const db = new DatabaseSync(dbPath);
  try {
    const quota = new BrightDataQuota(db);
    quota.recordProof(proof, now);
    const earlier = new Date('2026-12-04T06:01:00Z');
    quota.recordProof({ ...proof, used: 103, observedAt: earlier.toISOString() }, earlier);
    db.prepare('UPDATE brightdata_quota_observations SET observed_at=? WHERE observed_at=?')
      .run('2026-12-04T13:01:00+07:00', earlier.toISOString());
    const reserved = new Date('2026-12-04T06:02:00Z');
    quota.reserve({ requestId: 'r1', jobId: 'j', runId: 'run', groupUrl: 'group', bucket: 'primary', cap: 20 }, reserved);
    quota.finish('r1', 'ambiguous', null, null, reserved);
    const later = new Date('2026-12-04T06:03:00Z');
    expect(() => quota.recordProof({ ...proof, used: 103, observedAt: later.toISOString() }, later,
      [{ requestId: 'r1', credits: 3, evidenceRef: 'fixture charge', finalBilling: true }])).toThrow(/usage does not cover/i);
    expect(quota.summary(proof.month, later)).toMatchObject({ unresolved: 1, unaccountedCredits: 20 });
  } finally { db.close(); }
});

test('uses the actual pre-reservation instant even when the legacy baseline uses an offset', () => {
  const db = new DatabaseSync(dbPath);
  try {
    const quota = new BrightDataQuota(db);
    quota.recordProof(proof, now);
    db.prepare('UPDATE brightdata_quota_observations SET observed_at=?').run('2026-12-04T13:00:00+07:00');
    const reserved = new Date('2026-12-04T06:02:00Z');
    quota.reserve({ requestId: 'r1', jobId: 'j', runId: 'run', groupUrl: 'group', bucket: 'primary', cap: 20 }, reserved);
    quota.finish('r1', 'completed', 3, null, reserved);
    const later = new Date('2026-12-04T06:03:00Z');
    quota.recordProof({ ...proof, used: 103, observedAt: '2026-12-04T13:03:00+07:00' }, later,
      [{ requestId: 'r1', credits: 3, evidenceRef: 'fixture charge', finalBilling: true }]);
    expect(quota.summary(proof.month, later)).toMatchObject({ observedAt: later.toISOString(), unaccountedCredits: 0 });
  } finally { db.close(); }
});

test('rejects conflicting observations at equivalent UTC and offset timestamps', () => {
  const db = new DatabaseSync(dbPath);
  try {
    const quota = new BrightDataQuota(db);
    quota.recordProof(proof, now);
    db.prepare('UPDATE brightdata_quota_observations SET observed_at=?').run('2026-12-04T13:00:00+07:00');
    expect(() => quota.recordProof({ ...proof, used: 103 }, now)).toThrow(/conflicting provider observation/i);
    expect(quota.summary(proof.month, now).providerUsed).toBe(100);
    quota.recordProof(proof, now);
    expect(db.prepare('SELECT COUNT(*) AS n FROM brightdata_quota_observations').get()?.n).toBe(1);
  } finally { db.close(); }
});
