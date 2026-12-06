import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveBrightDataAcquisition } from '../src/services/brightdata-acquisition';

const acquiredAt = '2026-12-04T06:01:00.000Z';
const runId = '2026-12-04T06-00-00_abcdef';
const group = 'https://www.facebook.com/groups/385053483002145';
let dir: string;
let db: DatabaseSync;
let filename: string;
let input: { controlDb: string; jobId: string; sourceRunId: string; replayFile?: string };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-acquisition-'));
  filename = path.join(dir, 'control.sqlite');
  db = new DatabaseSync(filename);
  db.exec(`CREATE TABLE brightdata_jobs(id TEXT,run_id TEXT,status TEXT, resume_existing INTEGER,group_count INTEGER,result_json TEXT,start_date TEXT,end_date TEXT);
    CREATE TABLE brightdata_schedule_windows(job_id TEXT,window_key TEXT);
    CREATE TABLE brightdata_quota_requests(request_id TEXT,job_id TEXT,run_id TEXT,group_url TEXT,state TEXT,records_received INTEGER,cap INTEGER,snapshot_id TEXT,created_at TEXT);`);
  db.prepare('INSERT INTO brightdata_jobs VALUES(?,?,?,?,?,?,?,?)').run('job',runId,'classifying',0,1,JSON.stringify({sourceRunId:runId,acquiredAt,recordsReceived:1}),'2026-12-03','2026-12-04');
  db.prepare('INSERT INTO brightdata_schedule_windows VALUES(?,?)').run('job','2026-12-04T13:00+07:00');
  db.prepare('INSERT INTO brightdata_quota_requests VALUES(?,?,?,?,?,?,?,?,?)').run('request','job',runId,group,'completed',1,2,null,'2026-12-04T06:00:01.000Z');
  input = {controlDb:filename,jobId:'job',sourceRunId:runId};
});
afterEach(() => { db.close(); fs.rmSync(dir,{recursive:true,force:true}); });

const raw = () => ({requestId:'request',request:{input:[{url:group,start_date:'2026-12-03',end_date:'2026-12-04'}],limit_per_input:2},status:200,response:[{post_id:'fixture'}]});

test('scheduled acquisition uses verified raw run identity and original completion time', () => {
  const resolved = resolveBrightDataAcquisition(input);
  expect(resolved.context).toMatchObject({runType:'DISCOVERY',atomicDbStage:true,observedAt:acquiredAt,acquisition:{runId,batchId:runId,acquiredAt}});
  resolved.validateRaw([raw()]);
  expect(() => resolved.validateRaw([{...raw(),requestId:'wrong'}])).toThrow(/raw/i);
  expect(() => resolved.validateRaw([])).toThrow(/raw/i);
  expect(() => resolved.validateRaw([{...raw(),status:503}])).toThrow(/raw/i);
});

test('explicit historical replay ignores scheduler environment and has no acquisition metadata', () => {
  const {context} = resolveBrightDataAcquisition({...input,controlDb:'missing',replayFile:'historical.json'});
  expect(context.runType).toBe('REPLAY');
  expect(context).not.toHaveProperty('observedAt');
  expect(context).not.toHaveProperty('acquisition');
});

test('manual job and standalone raw replay receive no scheduler metadata', () => {
  db.exec('DELETE FROM brightdata_schedule_windows');
  expect(resolveBrightDataAcquisition(input).context).not.toHaveProperty('acquisition');
  expect(resolveBrightDataAcquisition({}).context.runType).toBe('REPLAY');
});

test('scheduled classification refuses mismatched identity or incomplete ledger', () => {
  expect(() => resolveBrightDataAcquisition({...input,sourceRunId:'other'})).toThrow(/identity/i);
  db.exec("UPDATE brightdata_quota_requests SET state='accepted'");
  expect(() => resolveBrightDataAcquisition(input)).toThrow(/ledger/i);
});

test('accepted snapshot requires the matching locally downloaded response', () => {
  db.exec("UPDATE brightdata_quota_requests SET snapshot_id='snapshot'");
  const { validateRaw } = resolveBrightDataAcquisition(input);
  const snapshot = { ...raw(), status: 202, snapshotId: 'snapshot', response: { snapshot_id: 'snapshot' }, records: [{ post_id: 'fixture' }] };
  validateRaw([snapshot]);
  expect(() => validateRaw([{ ...snapshot, records: undefined }])).toThrow(/raw/i);
  expect(() => validateRaw([{ ...snapshot, snapshotId: 'other' }])).toThrow(/raw/i);
  expect(() => validateRaw([{ ...snapshot, records: [] }])).toThrow(/raw/i);
});

test('completed and interrupted processing retain original acquisition time', () => {
  for (const status of ['completed', 'needs_review', 'failed']) {
    db.prepare('UPDATE brightdata_jobs SET status=?').run(status);
    expect(resolveBrightDataAcquisition(input).context.observedAt).toBe(acquiredAt);
  }
  db.exec('UPDATE brightdata_jobs SET result_json=NULL');
  expect(() => resolveBrightDataAcquisition(input)).toThrow(/identity/i);
});
