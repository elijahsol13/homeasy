import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BrightDataQuota, BRIGHTDATA_DATASET_ID } from '../src/services/brightdata-quota';
import { BrightDataJobStore } from '../src/services/brightdata-job-control';
import { runMigrations } from '../src/database/migrate';
import { initKhmer24RunReceipts, receiveKhmer24Run } from '../src/database/khmer24-run-receipts';
import { WeeklySourceReportService, latestWeeklyDeadline, collectWeeklySources, collectBrightDataLedger, buildWeeklySourceReport } from '../src/services/weekly-source-report.service';

const sunday = Date.parse('2026-12-06T13:00:00Z');
const day = 86400_000;

describe('weekly source report', () => {
  let db: DatabaseSync;
  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    runMigrations(db);
    initKhmer24RunReceipts(db);
    db.prepare('UPDATE weekly_source_report_rollout SET observation_coverage_ms=?').run(sunday - 14 * day);
    db.prepare('UPDATE weekly_source_report_rollout SET activated_at_ms=?').run(sunday - 7 * day);
  });
  afterEach(() => db.close());

  it('uses Sunday 20:00 Cambodia time as a stable reporting boundary', () => {
    expect(latestWeeklyDeadline(sunday - 1)).toBe(sunday - 7 * day);
    expect(latestWeeklyDeadline(sunday)).toBe(sunday);
    expect(latestWeeklyDeadline(sunday + day)).toBe(sunday);
  });

  it('distinguishes a received empty run, coalesced windows and windows without receipts', () => {
    receiveKhmer24Run(db, { runId: '2026-12-06T13:00', windows: ['2026-12-06T09:00','2026-12-06T13:00'], revision: 1,
      startedAtMs: Date.parse('2026-12-06T13:00:00+07:00'), finishedAtMs: Date.parse('2026-12-06T13:01:00+07:00'),
      collection: 'success', collectionError: null, collected: 0, delivery: 'not_required', deliveryFailures: 0, summaryFailures: 0 }, sunday - 1000);
    const stats = collectWeeklySources(db, sunday);
    expect(stats.khmer24).toMatchObject({ expected: 21, received: 1, successful: 1, coalesced: 1, unreported: 19, collected: 0 });
    expect(stats.brightdata.observations).toBe(0);
  });

  it('keeps the run revision known at the reporting cutoff after a later delivery update', () => {
    const run = { runId: '2026-12-06T13:00', windows: ['2026-12-06T13:00'], revision: 1,
      startedAtMs: Date.parse('2026-12-06T13:00:00+07:00'), finishedAtMs: Date.parse('2026-12-06T13:01:00+07:00'),
      collection: 'success', collectionError: null, collected: 2, delivery: 'error', deliveryFailures: 1, summaryFailures: 0 };
    receiveKhmer24Run(db, run, sunday - 2000);
    const before = collectWeeklySources(db, sunday).khmer24;
    expect(before).toMatchObject({ received: 1, collected: 2, deliveryErrors: 1, unreported: 20 });
    receiveKhmer24Run(db, run, sunday - 1000);
    receiveKhmer24Run(db, { ...run, revision: 2, deliveryFailures: 2 }, sunday + 1000);
    expect(collectWeeklySources(db, sunday).khmer24).toEqual(before);
  });

  it('materializes a report before the API has upgraded legacy Khmer24 receipts', async () => {
    const run = { runId: '2026-12-06T13:00', windows: ['2026-12-06T13:00'], revision: 1,
      startedAtMs: Date.parse('2026-12-06T13:00:00+07:00'), finishedAtMs: Date.parse('2026-12-06T13:01:00+07:00'),
      collection: 'success', collectionError: null, collected: 0, delivery: 'not_required', deliveryFailures: 0, summaryFailures: 0 };
    receiveKhmer24Run(db, run, sunday - 1000);
    db.exec('DROP TABLE khmer24_run_receipt_history');
    expect(collectWeeklySources(db, sunday).khmer24).toMatchObject({ received: 1, successful: 1, unreported: 20 });
    const send = jest.fn(async () => ({ status: 'sent' as const }));
    const service = new WeeklySourceReportService(db, [42], send,
      deadline => buildWeeklySourceReport(db, deadline, '/nonexistent/weekly-control.sqlite'));
    await service.tick(sunday + 1000);
    expect(db.prepare('SELECT deadline_ms FROM weekly_source_reports').all()).toEqual([{ deadline_ms: sunday }]);
    expect(db.prepare('SELECT revision, received_at_ms FROM khmer24_run_receipt_history').all())
      .toEqual([{ revision: 1, received_at_ms: sunday - 1000 }]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  function observation(id: number, run: number, key: string, item: number, registry: number, classification: string, change: string, method = 'BRIGHTDATA', at = sunday - 1000) {
    db.prepare(`INSERT INTO source_acquisition_observations
      (id,run_id,acquisition_run_key,source_item_id,source_registry_id,method,observed_at_ms,input_revision,classification,source_change,accepted_at_ms)
      VALUES(?,?,?,?,?,?,?,0,?,?,?)`).run(id,run,key,item,registry,method,at,classification,change,at);
  }
  function registry(id: number, name: string, url: string) {
    db.prepare('INSERT INTO source_registry(id,source_key,source_type,name,url) VALUES(?,?,?,?,?)')
      .run(id,'fixture:'+id,'FACEBOOK_GROUP',name,url);
  }
  function binding(observation: number, type: string, entity: number, created: number) {
    db.prepare(`INSERT INTO source_acquisition_bindings(observation_id,entity_type,entity_id,created_in_run,bound_at_ms)
      VALUES(?,?,?,?,(SELECT accepted_at_ms FROM source_acquisition_observations WHERE id=?))`).run(observation,type,entity,created,observation);
  }

  it('counts stable acquisition runs, accepted observations, distinct source items and canonical bindings independently', () => {
    registry(9001,'Group A','https://www.facebook.com/groups/a/');
    registry(9002,'Group B','https://www.facebook.com/groups/b/');
    observation(1,11,'job-a',101,9001,'HOUSING_SUPPLY','new');
    observation(2,12,'job-a',102,9001,'UNCLASSIFIED','new');
    observation(3,13,'job-b',101,9001,'HOUSING_SUPPLY','unchanged');
    observation(4,14,'job-b',103,9002,'HOUSING_DEMAND','new');
    observation(5,15,'slot',104,9002,'HOUSING_SUPPLY','new','KHMER24_SCRAPER');
    binding(1,'property',10,1); binding(1,'property',11,1); binding(1,'listing',20,1);
    binding(3,'property',10,0); binding(4,'demand',30,1); binding(5,'property',10,0);
    const s = collectWeeklySources(db,sunday);
    expect(s.brightdata).toMatchObject({ observations:4,runs:2,items:3,unclassified:1,boundObservations:3,newProperties:2 });
    expect(s.groups.find(g => g.name === 'Group A')).toMatchObject({ observations:3,items:2,runs:2,newProperties:2,unclassified:1,boundObservations:2 });
    expect(s.overlap).toContainEqual({type:'property',count:1});
    expect(s.combined).toContainEqual({type:'property',distinctCount:2,created:2});
  });

  it('respects both cutoff boundaries and separates late creations from the acquisition cohort', () => {
    registry(9001,'Group A','https://www.facebook.com/groups/a');
    observation(1,11,'prior',101,9001,'HOUSING_SUPPLY','new','BRIGHTDATA',sunday-7*day);
    observation(2,12,'current',102,9001,'HOUSING_SUPPLY','new','BRIGHTDATA',sunday);
    observation(3,13,'future',103,9001,'HOUSING_SUPPLY','new','BRIGHTDATA',sunday+1);
    observation(4,14,'legacy',104,9001,'HOUSING_SUPPLY','new','BRIGHTDATA',sunday-1);
    db.prepare('UPDATE source_acquisition_observations SET accepted_at_ms=NULL WHERE id=4').run();
    binding(1,'property',10,1); binding(2,'property',11,1); binding(3,'property',12,1); binding(4,'property',13,1);
    db.prepare('UPDATE source_acquisition_bindings SET bound_at_ms=? WHERE observation_id=1').run(sunday);
    const s = collectWeeklySources(db,sunday);
    expect(s.brightdata).toMatchObject({ observations:1,newProperties:1,latestAcceptedMs:sunday });
    expect(s.combined).toEqual([{type:'property',distinctCount:1,created:1}]);
    expect(s.lateCreations).toEqual([{method:'BRIGHTDATA',type:'property',created:1}]);
    expect(collectWeeklySources(db,sunday+7*day).lateCreations).toEqual([]);
    expect(buildWeeklySourceReport(db,sunday,'/nonexistent/weekly-control.sqlite'))
      .toContain('Создано за неделю из ранее принятых наблюдений: 1 объектов / 0 объявлений.');
  });

  it('counts successfully classified housing-adjacent observations separately from unresolved classifications', () => {
    registry(9001,'Group A','https://www.facebook.com/groups/a');
    observation(1,11,'prior',101,9001,'HOUSING_ADJACENT','new','BRIGHTDATA',sunday-8*day);
    db.prepare('UPDATE source_acquisition_observations SET resolved_at_ms=? WHERE id=1').run(sunday-1000);
    observation(2,12,'current',102,9001,'HOUSING_ADJACENT','new');
    observation(3,12,'current',103,9001,'UNCLASSIFIED','new');
    observation(4,13,'slot',104,9001,'HOUSING_ADJACENT','new','KHMER24_SCRAPER');
    const current = collectWeeklySources(db,sunday);
    expect(current.brightdata).toMatchObject({ observations:2,adjacent:1,unclassified:1 });
    expect(current.khmer24).toMatchObject({ observations:1,adjacent:1,unclassified:0 });
    expect(current.groups[0]).toMatchObject({ observations:2,unclassified:1 });
    expect(current.lateResolutions).toEqual([{method:'BRIGHTDATA',classification:'HOUSING_ADJACENT',count:1}]);
    expect(collectWeeklySources(db,sunday-7*day).brightdata).toMatchObject({ adjacent:0,unclassified:1 });
    expect(buildWeeklySourceReport(db,sunday,'/nonexistent/weekly-control.sqlite'))
      .toContain('смежные: 2; нерелевантные: 0; без классификации: 1.');
  });

  it('retains recent acceptance and late binding even when acquisition is older than the retention period', async () => {
    registry(9001,'Group A','https://www.facebook.com/groups/a');
    observation(1,11,'delayed',101,9001,'HOUSING_SUPPLY','new','BRIGHTDATA',sunday-91*day);
    observation(2,12,'late-bound',102,9001,'HOUSING_SUPPLY','new','BRIGHTDATA',sunday-91*day);
    observation(3,13,'expired',103,9001,'HOUSING_SUPPLY','new','BRIGHTDATA',sunday-91*day);
    db.prepare('UPDATE source_acquisition_observations SET accepted_at_ms=? WHERE id=1').run(sunday-1);
    binding(1,'property',10,1); binding(2,'property',11,1); binding(3,'property',12,1);
    db.prepare('UPDATE source_acquisition_bindings SET bound_at_ms=? WHERE observation_id=2').run(sunday-1);
    await new WeeklySourceReportService(db,[],async()=>({status:'sent'}),()=> 'Report').tick(sunday);
    expect(db.prepare('SELECT id FROM source_acquisition_observations ORDER BY id').all()).toEqual([{id:1},{id:2}]);
    expect(db.prepare('SELECT observation_id FROM source_acquisition_bindings ORDER BY observation_id').all())
      .toEqual([{observation_id:1},{observation_id:2}]);
    expect(collectWeeklySources(db,sunday).lateCreations).toEqual([{method:'BRIGHTDATA',type:'property',created:1}]);
  });

  it('reports accepted demand separately from unavailable or partial canonical demand coverage', () => {
    registry(9001,'Group A','https://www.facebook.com/groups/a');
    observation(1,11,'job-a',101,9001,'HOUSING_DEMAND','new');
    observation(2,12,'job-a',102,9001,'HOUSING_SUPPLY','new');
    binding(2,'property',10,1);
    binding(2,'listing',20,1);
    const s = collectWeeklySources(db,sunday);
    expect(s.brightdata).toMatchObject({ demand:1,demandObjects:0,demandBoundObservations:0,missingHousingBindings:0 });
    const report = buildWeeklySourceReport(db,sunday,'/nonexistent/weekly-control.sqlite');
    expect(report).toContain('Спрос: принятых наблюдений 1; канонический учёт недоступен');
    expect(report).not.toContain('спрос: 0.');
    observation(3,13,'job-b',103,9001,'HOUSING_DEMAND','new');
    binding(3,'demand',30,1);
    expect(buildWeeklySourceReport(db,sunday,'/nonexistent/weekly-control.sqlite')).toContain('Спрос: принятых наблюдений 2; канонических объектов со связью 1 (покрытие частичное)');
  });

  it('joins settled credits to the exact acquisition run and group, excluding post-cutoff settlements', () => {
    registry(9001,'Group A','https://www.facebook.com/groups/a?sorting_setting=CHRONOLOGICAL');
    observation(1,11,'job-a',101,9001,'HOUSING_SUPPLY','new');
    binding(1,'property',10,1);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'weekly-ledger-'));
    const file = path.join(dir,'control.sqlite');
    try {
      const control = new DatabaseSync(file);
      new BrightDataQuota(control);
      const insert = control.prepare(`INSERT INTO brightdata_quota_requests
        (request_id,month,job_id,run_id,group_url,bucket,cap,state,records_received,billed_credits,reconciliation_ref,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      const before = new Date(sunday-2000).toISOString();
      const after = new Date(sunday+2000).toISOString();
      insert.run('r1','2026-12','j1','job-a','https://www.facebook.com/groups/a/','primary',10,'completed',1,5,'proof',before,before);
      insert.run('r2','2026-12','j2','job-b','https://www.facebook.com/groups/a/','primary',10,'completed',1,9,'proof',before,after);
      insert.run('r3','2026-12','j3','job-c','https://www.facebook.com/groups/b','secondary',10,'completed',0,2,'proof',before,before);
      control.close();
      expect(collectBrightDataLedger(file,sunday)).toMatchObject({ billed:7,unsettled:1,remaining:null });
      const report = buildWeeklySourceReport(db,sunday,file);
      expect(report).toContain('Запросы со связью по запуску и группе: 1/3');
      expect(report).toMatch(/Group A:.*5 \(1\/2, связь 1\)/);
      expect(report).toMatch(/b:.*2 \(1\/1, связь 0\)/);
      expect(report).not.toContain('200.0');
    } finally { fs.rmSync(dir,{recursive:true,force:true}); }
  });

  it('reports jobs without provider requests, partial collections and unknown cutoff states separately', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-job-states-'));
    const file = path.join(dir, 'control.sqlite');
    const store = new BrightDataJobStore(file);
    store.close();
    const control = new DatabaseSync(file);
    try {
      const before = new Date(sunday - 2000).toISOString();
      const after = new Date(sunday + 2000).toISOString();
      const job = control.prepare(`INSERT INTO brightdata_jobs
        (id,request_key,run_id,scope,budget,start_date,end_date,group_ids,group_count,per_group_limit,max_requests,
         status,user_id,chat_id,created_at,updated_at) VALUES(?,?,?,'all',20,'2026-12-01','2026-12-06','[]',2,10,2,?,0,0,?,?)`);
      job.run('preflight', 'key1', 'run1', 'failed', before, before);
      job.run('partial', 'key2', 'run2', 'failed', before, before);
      job.run('late', 'key3', 'run3', 'completed', before, after);
      const request = control.prepare(`INSERT INTO brightdata_quota_requests
        (request_id,month,job_id,run_id,group_url,bucket,cap,state,records_received,created_at,updated_at)
        VALUES(?,'2026-12',?,'run2','https://www.facebook.com/groups/a','primary',10,?,?,?,?)`);
      request.run('r1','partial','completed',3,before,before);
      request.run('r2','partial','failed',null,before,before);
      request.run('r3','late','completed',1,before,after);
      expect(collectBrightDataLedger(file,sunday)).toMatchObject({
        jobs: 2, jobStates: { total:3, completed:0, failed:2, needsReview:0, cancelled:0, active:0, unknown:1, partial:1 },
        unknownRequests:1, openRequests:0,
      });
      const report = buildWeeklySourceReport(db,sunday,file);
      expect(report).toContain('Задания по журналу: 3; завершено: 0; ошибки: 2');
      expect(report).toContain('частичный сбор: 1');
      expect(report).toContain('состояние на срез неизвестно: 1');
    } finally {
      control.close();
      fs.rmSync(dir,{recursive:true,force:true});
    }
  });

  it('reports owner-approved monthly row counting without inventing billed credits', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-local-counted-'));
    const file = path.join(dir, 'control.sqlite');
    const control = new DatabaseSync(file);
    try {
      const quota = new BrightDataQuota(control);
      const baseline = new Date('2026-12-01T03:00:00Z');
      quota.recordProof({ month:'2026-12', accountRef:'fixture', cap:5000, used:0,
        observedAt:baseline.toISOString(), evidenceRef:'owner decision', datasetId:BRIGHTDATA_DATASET_ID,
        accountingMode:'local_counted', maxCreditsPerRecord:1, hardCapVerified:false,
        limitVerified:false, freeCapVerified:false, billingPeriodVerified:false }, baseline);
      const before = new Date(sunday-2000);
      quota.reserve({requestId:'r1',jobId:'j',runId:'run',groupUrl:'https://www.facebook.com/groups/a',bucket:'primary',cap:20},before);
      quota.finish('r1','completed',3,'snapshot',before);
      expect(collectBrightDataLedger(file,sunday)).toMatchObject({accountingMode:'local_counted',remaining:4997,
        billed:null,providerUsed:null,localBaseline:0,reservedCredits:3,records:3,localCredits:3,accountedCredits:3,unaccountedRequests:0});
      expect(buildWeeklySourceReport(db,sunday,file)).toContain('Локальный остаток: 4997/5000');
      const next = Date.parse('2027-01-03T13:00:00Z');
      expect(collectBrightDataLedger(file,next)).toMatchObject({accountingMode:'local_counted',remaining:5000,carryoverRequests:0});
    } finally { control.close(); fs.rmSync(dir,{recursive:true,force:true}); }
  });

  it('reports a month-long local baseline and reserves the full cap at the actual cutoff instant', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-local-ledger-'));
    const file = path.join(dir, 'control.sqlite');
    const control = new DatabaseSync(file);
    try {
      const quota = new BrightDataQuota(control);
      const baseline = new Date('2026-12-01T03:00:00Z');
      quota.recordProof({ month:'2026-12', accountRef:'fixture', cap:5000, used:100,
        observedAt:baseline.toISOString(), evidenceRef:'fixture', datasetId:BRIGHTDATA_DATASET_ID,
        accountingMode:'local_reserved', maxCreditsPerRecord:1, hardCapVerified:false,
        limitVerified:true, freeCapVerified:true, billingPeriodVerified:true }, baseline);
      const before = new Date(sunday-2000);
      quota.reserve({requestId:'r1',jobId:'j',runId:'run',groupUrl:'https://www.facebook.com/groups/a',bucket:'primary',cap:20},before);
      quota.finish('r1','completed',3,'snapshot',before);
      control.prepare('UPDATE brightdata_quota_requests SET created_at=?,updated_at=? WHERE request_id=?')
        .run('2026-12-06T19:59:58+07:00','2026-12-06T19:59:59+07:00','r1');
      const report = buildWeeklySourceReport(db,sunday,file);
      expect(collectBrightDataLedger(file,sunday)).toMatchObject({accountingMode:'local_reserved',remaining:4880,billed:null,unsettled:1,reservedCredits:20,records:3});
      expect(report).toContain('Локальный расчётный остаток: 4880');
      expect(report).toContain('Резерв незакрытых запросов за месяц: 20');
      expect(report).toContain('Объектов на 100 кредитов: недостаточно подтверждённых данных');
      expect(report.length).toBeLessThanOrEqual(4000);
      control.prepare('UPDATE brightdata_quota_requests SET updated_at=? WHERE request_id=?')
        .run('2026-12-06T06:00:01-07:00','r1');
      expect(collectBrightDataLedger(file,sunday)).toMatchObject({remaining:null,unknownRequests:1,billed:null,records:null,reservedCredits:20});
      control.prepare('UPDATE brightdata_quota_months SET observed_at=?').run('2026-12-06T06:00:01-07:00');
      expect(collectBrightDataLedger(file,sunday)).toMatchObject({remaining:null,proofAt:null});
      control.prepare('UPDATE brightdata_quota_requests SET updated_at=? WHERE request_id=?')
        .run('2026-12-06T19:59:59+07:00','r1');
      control.prepare('UPDATE brightdata_quota_months SET observed_at=?').run('2026-11-31T06:00:00Z');
      expect(collectBrightDataLedger(file,sunday)).toMatchObject({remaining:null,proofAt:null});
      control.prepare('UPDATE brightdata_quota_months SET observed_at=?').run(baseline.toISOString());
      control.prepare('UPDATE brightdata_quota_requests SET updated_at=? WHERE request_id=?').run('2026-11-36T06:00:00Z','r1');
      expect(collectBrightDataLedger(file,sunday)).toMatchObject({remaining:null,unknownRequests:1,reservedCredits:20});
    } finally { control.close(); fs.rmSync(dir,{recursive:true,force:true}); }
  });

  it('reads a legacy provider ledger without migrating its schema', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-legacy-ledger-'));
    const file = path.join(dir, 'control.sqlite');
    const control = new DatabaseSync(file);
    try {
      const quota = new BrightDataQuota(control);
      const at = new Date(sunday-1000);
      quota.recordProof({month:'2026-12', accountRef:'fixture',cap:5000,used:50,observedAt:at.toISOString(),
        evidenceRef:'fixture',datasetId:BRIGHTDATA_DATASET_ID,maxCreditsPerRecord:1,hardCapVerified:true,
        limitVerified:true,freeCapVerified:true,billingPeriodVerified:true},at);
      control.exec('ALTER TABLE brightdata_quota_months DROP COLUMN accounting_mode');
      expect(collectBrightDataLedger(file,sunday)).toMatchObject({accountingMode:'provider',remaining:4950,reservedCredits:0});
      expect(control.prepare('PRAGMA table_info(brightdata_quota_months)').all().some(row=>row.name==='accounting_mode')).toBe(false);
    } finally { control.close(); fs.rmSync(dir,{recursive:true,force:true}); }
  });

  it('includes prior-month unsettled exposure and over-limit counts without charging the current group buckets', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-carryover-ledger-'));
    const file = path.join(dir, 'control.sqlite');
    const control = new DatabaseSync(file);
    try {
      const quota = new BrightDataQuota(control);
      const prior = new Date('2026-11-29T03:00:00Z');
      const proof = {month:'2026-11', accountRef:'fixture',cap:5000,used:100,observedAt:prior.toISOString(),
        evidenceRef:'fixture',datasetId:BRIGHTDATA_DATASET_ID,maxCreditsPerRecord:1,hardCapVerified:false,
        accountingMode:'local_reserved' as const,limitVerified:true,freeCapVerified:true,billingPeriodVerified:true};
      quota.recordProof(proof,prior);
      quota.reserve({requestId:'old',jobId:'j',runId:'run',groupUrl:'https://www.facebook.com/groups/a',bucket:'primary',cap:20},new Date(prior.getTime()+1000));
      expect(()=>quota.finish('old','completed',25,'snapshot',new Date(prior.getTime()+2000))).toThrow();
      const current = new Date('2026-12-01T03:00:00Z');
      quota.recordProof({...proof,month:'2026-12',used:100,observedAt:current.toISOString()},current);
      expect(collectBrightDataLedger(file,sunday)).toMatchObject({remaining:4875,reservedCredits:25,carryoverRequests:1,carryoverCredits:25,acquisitionBlocked:true,buckets:expect.arrayContaining([{bucket:'primary',committed:0}])});
      expect(buildWeeklySourceReport(db,sunday,file)).toContain('прошлых месяцев: 25');
      const late = new Date(sunday+1000);
      quota.recordProof({...proof,used:125,observedAt:late.toISOString()},late,[{requestId:'old',credits:25,evidenceRef:'final',finalBilling:true}]);
      expect(collectBrightDataLedger(file,sunday)).toMatchObject({remaining:null,reservedCredits:20,carryoverRequests:1,unknownExposureRequests:1,acquisitionBlocked:null});
      expect(buildWeeklySourceReport(db,sunday,file)).toContain('состояние резерва на срез неизвестно');
      expect(collectBrightDataLedger(file,sunday+day)).toMatchObject({remaining:4900,reservedCredits:0,carryoverRequests:0,carryoverCredits:0,acquisitionBlocked:true});
      expect(buildWeeklySourceReport(db,sunday+day,file)).toContain('требуется новое подтверждение лимитов');
    } finally { control.close(); fs.rmSync(dir,{recursive:true,force:true}); }
  });

  it('retains a verified provider observation above the free monthly cap', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-above-cap-ledger-'));
    const file = path.join(dir, 'control.sqlite');
    const control = new DatabaseSync(file);
    try {
      const quota = new BrightDataQuota(control);
      const at = new Date(sunday-1000);
      quota.recordProof({month:'2026-12',accountRef:'fixture',cap:5000,used:5001,observedAt:at.toISOString(),
        evidenceRef:'fixture',datasetId:BRIGHTDATA_DATASET_ID,maxCreditsPerRecord:1,hardCapVerified:true,
        limitVerified:true,freeCapVerified:true,billingPeriodVerified:true},at);
      expect(collectBrightDataLedger(file,sunday)).toMatchObject({accountingMode:'provider',remaining:0,providerUsed:5001,providerCap:5000,acquisitionBlocked:true});
      expect(buildWeeklySourceReport(db,sunday,file)).toContain('5001/5000');
    } finally { control.close(); fs.rmSync(dir,{recursive:true,force:true}); }
  });

  it('reports unresolved current-month requests outside the weekly interval', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-old-open-ledger-'));
    const file = path.join(dir, 'control.sqlite');
    const control = new DatabaseSync(file);
    try {
      const quota = new BrightDataQuota(control);
      const at = new Date(sunday-1000);
      const deadline = sunday+14*day;
      quota.recordProof({month:'2026-12',accountRef:'fixture',cap:5000,used:100,observedAt:at.toISOString(),
        evidenceRef:'fixture',datasetId:BRIGHTDATA_DATASET_ID,maxCreditsPerRecord:1,hardCapVerified:false,
        accountingMode:'local_reserved',limitVerified:true,freeCapVerified:true,billingPeriodVerified:true},at);
      quota.reserve({requestId:'old',jobId:'j',runId:'run',groupUrl:'https://www.facebook.com/groups/a',bucket:'primary',cap:20},at);
      quota.finish('old','ambiguous',null,null,at);
      expect(collectBrightDataLedger(file,deadline)).toMatchObject({requests:0,unresolvedRequests:1,carryoverRequests:0,remaining:4880,acquisitionBlocked:false});
      expect(buildWeeklySourceReport(db,deadline,file)).toContain('Незакрытых финансовых блокировок: 1; новые запросы заблокированы до сверки.');
    } finally { control.close(); fs.rmSync(dir,{recursive:true,force:true}); }
  });

  it('calculates yield and a conditional forecast using the real reconciled ledger, withholds redistribution for unbound demand', () => {
    const deadline = sunday + 14*day;
    const at = deadline - 10_000;
    registry(9001,'Group A','https://www.facebook.com/groups/a');
    registry(9002,'Group B','https://www.facebook.com/groups/b');
    observation(1,11,'job-a',101,9001,'HOUSING_SUPPLY','new','BRIGHTDATA',at);
    observation(2,12,'job-b',102,9002,'HOUSING_DEMAND','new','BRIGHTDATA',at);
    binding(1,'property',10,1); binding(1,'listing',20,1);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'weekly-real-ledger-'));
    const file = path.join(dir,'control.sqlite');
    const control = new DatabaseSync(file);
    try {
      const quota = new BrightDataQuota(control);
      const baseline = new Date(at-1000);
      const proof = { month:'2026-12', accountRef:'fixture', cap:5000, used:100,
        observedAt:baseline.toISOString(), evidenceRef:'fixture', datasetId:BRIGHTDATA_DATASET_ID,
        maxCreditsPerRecord:1, hardCapVerified:true, limitVerified:true, freeCapVerified:true, billingPeriodVerified:true };
      quota.recordProof(proof,baseline);
      for (const [group,bucket] of [['a','primary'],['b','secondary']] as const) {
        quota.reserve({requestId:group,jobId:'j-'+group,runId:'job-'+group,groupUrl:'https://www.facebook.com/groups/'+group,bucket,cap:1},new Date(at));
        quota.finish(group,'completed',1,'snapshot-'+group,new Date(at));
      }
      const reconciled = new Date(at+1000);
      quota.recordProof({...proof,used:102,observedAt:reconciled.toISOString()},reconciled,
        ['a','b'].map(requestId=>({requestId,credits:1,evidenceRef:'fixture settlement',finalBilling:true})));
      expect(collectBrightDataLedger(file,deadline)).toMatchObject({billed:2,remaining:4898,unsettled:0});
      const report = buildWeeklySourceReport(db,deadline,file);
      expect(report).toContain('Объектов на 100 кредитов (оценка по недельным итогам): 50.0');
      expect(report).toContain('Прогноз при недельном темпе');
      expect(report).toContain('Рекомендация: сохранить распределение');
      expect(report).toContain('Расчётный остаток');
    } finally { control.close(); fs.rmSync(dir,{recursive:true,force:true}); }
  });

  it('retires pending deliveries for removed administrators and prunes old observations and bindings', async () => {
    registry(9001,'Group A','https://www.facebook.com/groups/a/');
    observation(1,11,'old',101,9001,'HOUSING_SUPPLY','new','BRIGHTDATA',sunday-91*day);
    binding(1,'property',10,1);
    const send = jest.fn(async () => ({status:'retry' as const,retryAfterMs:1000}));
    await new WeeklySourceReportService(db,[1,2],send,()=> 'Report').tick(sunday);
    expect(db.prepare('SELECT COUNT(*) AS n FROM source_acquisition_bindings').get()).toEqual({n:0});
    const next = jest.fn(async () => ({status:'sent' as const}));
    await new WeeklySourceReportService(db,[1],next,()=> 'Report').tick(sunday+1000);
    expect(next.mock.calls).toEqual([[1,'Report']]);
    await new WeeklySourceReportService(db,[1,2],next,()=> 'Report').tick(sunday+2000);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('reports all key sections within the Telegram message limit with many groups', () => {
    for (let i=0;i<32;i++) {
      registry(9001+i,'Long group '+ '😀'.repeat(100)+i,'https://www.facebook.com/groups/'+i);
      observation(i+1,i+1,'job-'+i,i+1,9001+i,'IRRELEVANT','new');
    }
    const report = buildWeeklySourceReport(db,sunday, '/nonexistent/weekly-control.sqlite');
    expect(report.length).toBeLessThanOrEqual(4000);
    expect(report).toContain('Khmer24');
    expect(report).toContain('Общее (зафиксированные наблюдения)');
    expect(report).toContain('Ещё групп:');
    expect(report).toContain('недостаточно подтверждённых данных');
  });

  it('persists a single report and delivery for each recipient across restarts', async () => {
    const send = jest.fn(async () => ({ status: 'sent' as const }));
    const report = () => 'Weekly snapshot';
    const first = new WeeklySourceReportService(db, [1, 2], send, report);
    await first.tick(sunday);
    await first.tick(sunday + 1000);
    const restarted = new WeeklySourceReportService(db, [1, 2], send, () => 'changed');
    await restarted.tick(sunday + 2000);
    expect(send.mock.calls).toHaveLength(2);
    expect(send.mock.calls).toEqual([[1, 'Weekly snapshot'], [2, 'Weekly snapshot']]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM weekly_source_reports').get()).toEqual({ n: 1 });
  });

  it('retries a confirmed rejection, never automatically retries an ambiguous send', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({ status: 'retry', retryAfterMs: 1000 })
      .mockRejectedValueOnce(new Error('network ambiguity'));
    const service = new WeeklySourceReportService(db, [1], send, () => 'Report');
    await service.tick(sunday);
    await service.tick(sunday + 1000);
    await service.tick(sunday + 2 * day);
    expect(send).toHaveBeenCalledTimes(2);
    expect(db.prepare('SELECT status,attempts FROM weekly_source_report_deliveries').get()).toEqual({ status: 'uncertain', attempts: 2 });
  });

  it('does not backfill reports before activation and marks a stale send uncertain', async () => {
    db.prepare('UPDATE weekly_source_report_rollout SET activated_at_ms=?').run(sunday + 1);
    const send = jest.fn(async () => ({ status: 'sent' as const }));
    const service = new WeeklySourceReportService(db, [1], send, () => 'Report');
    await service.tick(sunday + day);
    expect(send).not.toHaveBeenCalled();
    await service.tick(sunday + 7 * day);
    db.prepare("UPDATE weekly_source_report_deliveries SET status='sending', updated_at_ms=?").run(sunday + 7 * day);
    await service.tick(sunday + 7 * day + 180_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(db.prepare('SELECT status FROM weekly_source_report_deliveries').get()).toEqual({ status: 'uncertain' });
  });
});
