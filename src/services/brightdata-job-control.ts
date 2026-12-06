/** Durable, single-writer Bright Data jobs shared by the Telegram bot and VPS worker. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { BrightDataQuota, scheduledWindows, type BrightDataBucket } from './brightdata-quota';
import { resolveBrightDataAcquisition } from './brightdata-acquisition';

const MAX_CLASSIFICATION_ATTEMPTS = 3;
const CLASSIFICATION_RETRY_DELAY_MS = 60_000;

export type BrightDataScope = 'top3' | 'all';
export type BrightDataStatus = 'queued' | 'collecting' | 'classifying' | 'completed' | 'cancelled' | 'failed' | 'needs_review';

export interface BrightDataPlan {
  scope: BrightDataScope;
  budget: number;
  startDate: string;
  endDate: string;
  groupIds: string[];
  groupCount: number;
  perGroupLimit: number;
  maxRequests: number;
}

export interface BrightDataJob extends BrightDataPlan {
  id: string;
  runId: string;
  status: BrightDataStatus;
  userId: number;
  chatId: number;
  cancelRequested: boolean;
  createdAt: string;
  updatedAt: string;
  error: string | null;
  result: Record<string, unknown> | null;
  resumeExisting: boolean;
  classificationAttempts: number;
  bucket: BrightDataBucket;
}

const TOP_THREE = ['385053483002145', '201561753758474', 'cheaprentsiemreap'];

export function buildBrightDataPlan(scope: BrightDataScope, budget: number, now = new Date()): BrightDataPlan {
  if (scope !== 'top3' && scope !== 'all') throw new Error('Unknown Bright Data scenario');
  if (![100, 500, 1000].includes(budget)) throw new Error('Choose 100, 500 or 1000 posts');
  const today = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Phnom_Penh', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
  const start = new Date(`${today}T00:00:00.000Z`);
  start.setUTCDate(start.getUTCDate() - (scope === 'top3' ? 14 : 30));
  const count = scope === 'top3' ? 3 : 16;
  return {
    scope, budget, startDate: start.toISOString().slice(0, 10), endDate: today,
    groupIds: scope === 'top3' ? [...TOP_THREE] : [],
    groupCount: count, perGroupLimit: Math.ceil(budget / count), maxRequests: count,
  };
}

interface JobRow {
  id: string; run_id: string; scope: BrightDataScope; budget: number;
  start_date: string; end_date: string; group_ids: string; group_count: number;
  per_group_limit: number; max_requests: number; status: BrightDataStatus;
  user_id: number; chat_id: number; cancel_requested: number;
  created_at: string; updated_at: string; error: string | null; result_json: string | null;
  resume_existing: number;
  classification_attempts: number;
  bucket: BrightDataBucket;
}

function fromRow(row: JobRow): BrightDataJob {
  return {
    id: row.id, runId: row.run_id, scope: row.scope, budget: row.budget,
    startDate: row.start_date, endDate: row.end_date, groupIds: JSON.parse(row.group_ids) as string[],
    groupCount: row.group_count, perGroupLimit: row.per_group_limit, maxRequests: row.max_requests,
    status: row.status, userId: row.user_id, chatId: row.chat_id,
    cancelRequested: row.cancel_requested === 1, createdAt: row.created_at, updatedAt: row.updated_at,
    error: row.error, result: row.result_json ? JSON.parse(row.result_json) as Record<string, unknown> : null,
    resumeExisting: row.resume_existing === 1, bucket: row.bucket,
    classificationAttempts: row.classification_attempts,
  };
}

export function brightDataControlPath(): string {
  return process.env.BRIGHTDATA_CONTROL_DB ?? path.resolve(process.cwd(), 'data', 'brightdata', 'control.sqlite');
}

export class BrightDataJobStore {
  private readonly db: DatabaseSync;
  readonly quota: BrightDataQuota;

  constructor(readonly dbPath = brightDataControlPath()) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS brightdata_jobs (
        id TEXT PRIMARY KEY, request_key TEXT NOT NULL UNIQUE, run_id TEXT NOT NULL UNIQUE,
        scope TEXT NOT NULL, budget INTEGER NOT NULL, start_date TEXT NOT NULL, end_date TEXT NOT NULL,
        group_ids TEXT NOT NULL, group_count INTEGER NOT NULL, per_group_limit INTEGER NOT NULL, max_requests INTEGER NOT NULL,
        user_id INTEGER NOT NULL, chat_id INTEGER NOT NULL, status TEXT NOT NULL,
        cancel_requested INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        error TEXT, result_json TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS brightdata_one_active ON brightdata_jobs ((1))
        WHERE status IN ('queued', 'collecting', 'classifying', 'needs_review');`);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const columns = this.db.prepare('PRAGMA table_info(brightdata_jobs)').all() as Array<{ name: string }>;
      if (!columns.some((column) => column.name === 'resume_existing')) {
        this.db.exec('ALTER TABLE brightdata_jobs ADD COLUMN resume_existing INTEGER NOT NULL DEFAULT 0');
      }
      if (!columns.some(column => column.name === 'bucket')) {
        this.db.exec("ALTER TABLE brightdata_jobs ADD COLUMN bucket TEXT NOT NULL DEFAULT 'reserve'");
      }
      if (!columns.some(column => column.name === 'classification_attempts')) {
        this.db.exec('ALTER TABLE brightdata_jobs ADD COLUMN classification_attempts INTEGER NOT NULL DEFAULT 0');
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.db.close();
      throw error;
    }
    this.quota = new BrightDataQuota(this.db);
  }

  scheduleRows() {
    return this.db.prepare('SELECT w.*,j.status AS job_status,j.error AS job_error FROM brightdata_schedule_windows w LEFT JOIN brightdata_jobs j ON j.id=w.job_id ORDER BY w.window_key').all();
  }

  isScheduledJob(id: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM brightdata_schedule_windows WHERE job_id=?').get(id));
  }

  /** One durable decision per local slot, with atomic enqueue and window linkage.
   * Catch up missed windows as history, without a paid backlog. */
  scheduleTick(now = new Date()): void {
    const current = scheduledWindows(now);
    const today = current[0].day;
    const last = this.db.prepare('SELECT MAX(day) AS day FROM brightdata_schedule_windows').get()?.day as string | null;
    const first = last && last < today ? Math.max(Date.parse(last + 'T00:00:00Z'), Date.parse(today + 'T00:00:00Z') - 30 * 86400000) : Date.parse(today + 'T00:00:00Z');
    for (let instant = first; instant <= Date.parse(today + 'T00:00:00Z'); instant += 86400000) {
      for (const window of scheduledWindows(new Date(instant))) {
        const start = Date.parse(window.key);
        if (start > now.getTime()) continue;
        this.db.exec('BEGIN IMMEDIATE');
        try {
          const existing = this.db.prepare('SELECT status FROM brightdata_schedule_windows WHERE window_key=?').get(window.key);
          if (!existing || existing.status === 'blocked') {
            let status = 'missed';
            let reason: string | null = 'Collection window elapsed';
            let jobId: string | null = null;
            if (now.getTime() < start + 3600000) {
              try {
                this.quota.assertAvailable(window.bucket, window.budget, now);
                const primary = [...TOP_THREE];
                const secondary = ['495676670504992','siemreaprealestate','1979336498978784','youthfitness2014'];
                const community = ['SiemReapExpatsLocals','900185676717876','366920920387861','392548891350210','binleangheng','493840595946947','598569030200616','SiemReapExpatConnection','cambodiana'];
                const pool = window.bucket === 'secondary' ? secondary : community;
                const ids = window.bucket === 'primary' ? primary : [pool[window.rotation % pool.length]];
                const datePlan = buildBrightDataPlan('top3',100,now);
                const plan: BrightDataPlan = { ...datePlan, scope: window.bucket === 'primary' ? 'top3' : 'all',
                  groupIds: ids, groupCount: ids.length, budget: window.budget,
                  perGroupLimit: Math.ceil(window.budget / ids.length), maxRequests: ids.length };
                const job = this.enqueue(plan, 0, 0, 'schedule:' + window.key, window.bucket);
                jobId = job.id;
                status = 'queued'; reason = null;
              } catch (error) {
                status = 'blocked'; reason = error instanceof Error ? error.message : String(error);
              }
            } else if (existing?.status === 'blocked') {
              status = 'blocked'; reason = 'Window elapsed while blocked';
            }
            this.db.prepare(`INSERT INTO brightdata_schedule_windows(window_key,day,hour,bucket,phase,budget,status,job_id,reason,updated_at)
              VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(window_key) DO UPDATE SET status=excluded.status,job_id=excluded.job_id,
              reason=excluded.reason,updated_at=excluded.updated_at`).run(window.key,window.day,window.hour,window.bucket,window.phase,
                window.budget,status,jobId,reason,now.toISOString());
          }
          this.db.exec('COMMIT');
        } catch (error) { this.db.exec('ROLLBACK'); throw error; }
      }
    }
  }

  reserveProviderRequest(jobId: string, runId: string, groupUrl: string, cap: number, startDate: string, endDate: string, requestId: string): void {
    const job = this.get(jobId);
    if (!job) throw new Error('Unknown Bright Data claimed job');
    const now = new Date();
    const groupId = groupUrl.split('/').pop()!;
    this.quota.reserve({ requestId, jobId, runId, groupUrl, bucket: job.bucket, cap }, now, job.budget, job.maxRequests, () => {
      const current = this.get(jobId);
      const window = this.db.prepare('SELECT window_key FROM brightdata_schedule_windows WHERE job_id=?').get(jobId);
      if (!current || current.status !== 'collecting' || current.cancelRequested || current.runId !== runId ||
          current.startDate !== startDate || current.endDate !== endDate || cap > current.perGroupLimit ||
          current.resumeExisting || (current.groupIds.length && !current.groupIds.includes(groupId)) ||
          (window && now.getTime() >= Date.parse(String(window.window_key)) + 3600000)) {
        throw new Error('Bright Data request differs from claimed job or collection window elapsed');
      }
    });
  }

  close(): void { this.db.close(); }

  get(id: string): BrightDataJob | null {
    const row = this.db.prepare('SELECT * FROM brightdata_jobs WHERE id=?').get(id) as unknown as JobRow | undefined;
    return row ? fromRow(row) : null;
  }

  latest(): BrightDataJob | null {
    const row = this.db.prepare('SELECT * FROM brightdata_jobs ORDER BY rowid DESC LIMIT 1').get() as unknown as JobRow | undefined;
    return row ? fromRow(row) : null;
  }

  enqueue(plan: BrightDataPlan, userId: number, chatId: number, requestKey: string, bucket: BrightDataBucket = 'reserve'): BrightDataJob {
    const duplicate = this.db.prepare('SELECT * FROM brightdata_jobs WHERE request_key=?').get(requestKey) as unknown as JobRow | undefined;
    if (duplicate) return fromRow(duplicate);
    const active = this.db.prepare(`SELECT status FROM brightdata_jobs
      WHERE status IN ('queued','collecting','classifying','needs_review') LIMIT 1`).get() as { status: string } | undefined;
    if (active) throw new Error(active.status === 'needs_review'
      ? 'Previous paid job needs manual review before new requests'
      : 'An active Bright Data job already exists');
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const runId = `${now.replace(/[:.]/g, '-').slice(0, 19)}_${crypto.randomBytes(3).toString('hex')}`;
    this.db.prepare(`INSERT INTO brightdata_jobs
      (id,request_key,run_id,scope,budget,start_date,end_date,group_ids,group_count,per_group_limit,max_requests,
       user_id,chat_id,status,created_at,updated_at,bucket)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?,?)`).run(id, requestKey, runId, plan.scope,
      plan.budget, plan.startDate, plan.endDate, JSON.stringify(plan.groupIds), plan.groupCount,
      plan.perGroupLimit, plan.maxRequests, userId, chatId, now, now, bucket);
    return this.get(id)!;
  }

  claimNext(now = new Date()): BrightDataJob | null {
    for (const row of this.db.prepare("SELECT w.window_key,w.job_id FROM brightdata_schedule_windows w JOIN brightdata_jobs j ON j.id=w.job_id WHERE j.status='queued' AND j.classification_attempts=0").all()) {
      if (now.getTime() >= Date.parse(String(row.window_key)) + 3600000) {
        this.update(String(row.job_id), 'cancelled', { error: 'Scheduled collection window elapsed before claim' });
      }
    }
    const retryCutoff = new Date(now.getTime() - CLASSIFICATION_RETRY_DELAY_MS).toISOString();
    const queued = this.db.prepare(`SELECT id FROM brightdata_jobs WHERE status='queued' AND cancel_requested=0
      AND (classification_attempts=0 OR updated_at<=?) ORDER BY rowid LIMIT 1`).get(retryCutoff) as { id: string } | undefined;
    if (!queued) return null;
    const changed = this.db.prepare(`UPDATE brightdata_jobs SET
      status=CASE WHEN classification_attempts=0 THEN 'collecting' ELSE 'classifying' END,
      classification_attempts=CASE WHEN classification_attempts=0 THEN 0 ELSE classification_attempts+1 END,
      updated_at=? WHERE id=? AND status='queued' AND cancel_requested=0
      AND classification_attempts<?`).run(now.toISOString(), queued.id, MAX_CLASSIFICATION_ATTEMPTS);
    return changed.changes ? this.get(queued.id) : null;
  }

  beginClassification(id: string, result: Record<string, unknown>): void {
    const changed = this.db.prepare(`UPDATE brightdata_jobs SET status='classifying',classification_attempts=1,
      result_json=?,error=NULL,updated_at=? WHERE id=? AND status='collecting' AND classification_attempts=0`).run(
      JSON.stringify(result), new Date().toISOString(), id);
    if (changed.changes !== 1) throw new Error('Bright Data collection is no longer eligible for classification');
  }

  /** Only the original scheduled acquisition with a complete ledger can be retried.
   * The worker revalidates the local raw cohort before launching classification. */
  classificationFailed(id: string, error: string, now = new Date(), retryable = true): void {
    const job = this.get(id);
    if (!job || job.status !== 'classifying') throw new Error('Bright Data job is not classifying');
    const attempts = Math.max(1, job.classificationAttempts);
    let retry = retryable && !job.cancelRequested && !job.resumeExisting && attempts < MAX_CLASSIFICATION_ATTEMPTS && this.isScheduledJob(id);
    if (retry) {
      try {
        const { context } = resolveBrightDataAcquisition({ controlDb: this.dbPath, jobId: id, sourceRunId: job.runId });
        retry = Boolean(context.acquisition);
      } catch { retry = false; }
    }
    this.db.prepare(`UPDATE brightdata_jobs SET
      status=CASE WHEN cancel_requested=1 THEN 'needs_review' ELSE ? END,
      classification_attempts=?,error=CASE WHEN cancel_requested=1 THEN ? ELSE ? END,updated_at=?
      WHERE id=? AND status='classifying'`).run(retry ? 'queued' : 'needs_review', attempts,
      'Classification needs operator review: ' + error,
      retry ? error : 'Classification needs operator review: ' + error, now.toISOString(), id);
  }

  /** Explicit operator action after verifying paid raw history and snapshots. */
  resumeReviewed(id: string, expectedRunId: string): BrightDataJob {
    const job = this.get(id);
    if (!job || job.runId !== expectedRunId) throw new Error('Bright Data run identity mismatch');
    if (job.status !== 'needs_review') throw new Error('Only reviewed interrupted jobs may resume');
    if (job.cancelRequested || job.classificationAttempts > 0 || job.scope !== 'top3' || job.budget !== 1000 ||
        job.groupCount !== 3 || job.perGroupLimit !== 334 || job.maxRequests !== 3 ||
        JSON.stringify(job.groupIds) !== JSON.stringify(TOP_THREE)) {
      throw new Error('Original paid job differs from expected approved plan; manual review required');
    }
    const changed = this.db.prepare(`UPDATE brightdata_jobs
      SET scope='all',group_ids='[]',group_count=16,per_group_limit=45,max_requests=16,
          resume_existing=1,status='queued',error=NULL,updated_at=?
      WHERE id=? AND run_id=? AND status='needs_review' AND cancel_requested=0`).run(
        new Date().toISOString(), id, expectedRunId);
    if (changed.changes !== 1) throw new Error('Reviewed Bright Data job changed before resume');
    return this.get(id)!;
  }

  requestCancel(id: string): BrightDataJob | null {
    this.db.prepare(`UPDATE brightdata_jobs SET cancel_requested=1,
      status=CASE WHEN status='queued' AND classification_attempts>0 THEN 'needs_review'
                  WHEN status='queued' THEN 'cancelled' ELSE status END,
      error=CASE WHEN status='queued' AND classification_attempts>0
                 THEN 'Classification cancelled; canonical commit requires operator review' ELSE error END,
      updated_at=? WHERE id=? AND status IN ('queued','collecting','classifying')`).run(new Date().toISOString(), id);
    return this.get(id);
  }

  isCancellationRequested(id: string): boolean {
    const row = this.db.prepare('SELECT cancel_requested FROM brightdata_jobs WHERE id=?').get(id) as { cancel_requested: number } | undefined;
    if (!row) throw new Error('Unknown Bright Data job; refusing provider request');
    return row.cancel_requested === 1;
  }

  update(id: string, status: BrightDataStatus, details: { error?: string; result?: Record<string, unknown> } = {}): void {
    const changed = this.db.prepare(`UPDATE brightdata_jobs SET status=?,updated_at=?,error=?,result_json=COALESCE(?,result_json) WHERE id=?`).run(
      status, new Date().toISOString(), details.error ?? null,
      details.result ? JSON.stringify(details.result) : null, id,
    );
    if (!changed.changes) throw new Error('Bright Data job no longer exists');
  }

  /** A reviewed incomplete collection can be closed without issuing another POST. */
  closeReviewed(id: string, evidenceRef: string): void {
    if (!evidenceRef.trim()) throw new Error('Review evidence required');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const job = this.get(id);
      if (!job || job.status !== 'needs_review') throw new Error('Only interrupted jobs can be closed after review');
      const unresolved = this.db.prepare("SELECT 1 FROM brightdata_quota_requests WHERE job_id=? AND billed_credits IS NULL AND state IN ('reserved','accepted','ambiguous','over_limit')").get(id);
      if (unresolved) throw new Error('Resolve provider reservations before closing review');
      this.update(id, 'failed', { error: 'Reviewed incomplete run: ' + evidenceRef, result: job.result ?? undefined });
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  /** A lost worker may have sent a billable POST. Never automatically replay it. */
  recoverInterrupted(): number {
    const classifying = this.db.prepare("SELECT id FROM brightdata_jobs WHERE status='classifying'").all();
    for (const row of classifying) {
      this.classificationFailed(String(row.id), 'Worker interrupted during classification');
    }
    const changed = this.db.prepare(`UPDATE brightdata_jobs
      SET status='needs_review', updated_at=?,error='Worker interrupted; inspect raw/snapshots before another paid POST'
      WHERE status='collecting'`).run(new Date().toISOString());
    return Number(changed.changes) + classifying.length;
  }
}
