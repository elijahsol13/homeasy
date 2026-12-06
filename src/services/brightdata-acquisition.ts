import { DatabaseSync } from 'node:sqlite';
import type { SourceRunContext } from '../modules/parser/ingestion-contracts';

interface AcquisitionInput {
  controlDb?: string;
  jobId?: string;
  sourceRunId?: string;
  replayFile?: string;
}

export interface BrightDataRawEnvelope {
  requestId?: string;
  request?: { input?: Array<{ url?: string; start_date?: string; end_date?: string; num_of_posts?: number }>; limit_per_input?: number };
  status?: number;
  response?: unknown;
  records?: unknown[];
  snapshotId?: string;
}

interface RequestRow {
  request_id: string;
  run_id: string;
  group_url: string;
  state: string;
  records_received: number | null;
  cap: number;
  snapshot_id: string | null;
  created_at: string;
}

interface JobRow {
  run_id: string;
  status: string;
  resume_existing: number;
  group_count: number;
  result_json: string | null;
  start_date: string;
  end_date: string;
}

export interface BrightDataAcquisitionResolution {
  context: SourceRunContext;
  validateRaw: (raw: BrightDataRawEnvelope[]) => void;
}

/** Attribute discovery only from the durable scheduler job and its completed raw cohort. */
export function resolveBrightDataAcquisition(input: AcquisitionInput): BrightDataAcquisitionResolution {
  const context: SourceRunContext = {
    runType: 'REPLAY', ingestionMethod: 'BRIGHTDATA', parserVersion: 'brightdata-unified-v1',
  };
  const validateRaw = () => {};
  if (input.replayFile || !input.jobId) return { context, validateRaw };
  if (!input.controlDb || !input.sourceRunId) throw new Error('Missing Bright Data control job identity');
  const db = new DatabaseSync(input.controlDb, { readOnly: true });
  try {
    const job = db.prepare('SELECT * FROM brightdata_jobs WHERE id=?').get(input.jobId) as unknown as JobRow | undefined;
    if (!job || job.run_id !== input.sourceRunId) throw new Error('Bright Data source run identity mismatch');
    const scheduled = db.prepare('SELECT window_key FROM brightdata_schedule_windows WHERE job_id=?').get(input.jobId);
    if (!scheduled) {
      if (job.status === 'classifying' && !job.resume_existing) context.runType = 'DISCOVERY';
      return { context, validateRaw };
    }
    const result = JSON.parse(job.result_json ?? '{}') as { sourceRunId?: string; acquiredAt?: string; recordsReceived?: number };
    const acquiredAt = result.acquiredAt;
    if (job.resume_existing || !['classifying', 'completed', 'failed', 'needs_review'].includes(job.status) ||
        result.sourceRunId !== job.run_id || typeof acquiredAt !== 'string' || !Number.isFinite(Date.parse(acquiredAt)) ||
        new Date(acquiredAt).toISOString() !== acquiredAt) {
      throw new Error('Missing or invalid scheduled Bright Data acquisition identity');
    }
    const requests = db.prepare('SELECT * FROM brightdata_quota_requests WHERE job_id=?').all(input.jobId) as unknown as RequestRow[];
    if (requests.length !== job.group_count || new Set(requests.map(row => row.group_url)).size !== job.group_count ||
        new Set(requests.map(row => row.request_id)).size !== requests.length || requests.some(row =>
          row.run_id !== job.run_id || row.state !== 'completed' || row.records_received === null ||
          !Number.isInteger(row.records_received) || row.records_received < 0 || row.records_received > row.cap ||
          !Number.isFinite(Date.parse(row.created_at)) || Date.parse(row.created_at) > Date.parse(acquiredAt)) ||
        requests.reduce((sum, row) => sum + (row.records_received ?? 0), 0) !== result.recordsReceived) {
      throw new Error('Incomplete or inconsistent Bright Data acquisition ledger');
    }
    context.runType = 'DISCOVERY';
    context.acquisition = { runId: job.run_id, batchId: job.run_id, acquiredAt };
    context.observedAt = acquiredAt;
    context.atomicDbStage = true;
    return { context, validateRaw(raw) {
      const byId = new Map(requests.map(row => [row.request_id, row]));
      if (raw.length !== requests.length) throw new Error('Incomplete Bright Data raw cohort');
      for (const envelope of raw) {
        const row = byId.get(envelope.requestId ?? '');
        const group = envelope.request?.input?.[0];
        const responseSnapshot = envelope.response && typeof envelope.response === 'object' && 'snapshot_id' in envelope.response
          ? envelope.response.snapshot_id : undefined;
        const records = row?.snapshot_id
          ? envelope.status === 202 && envelope.snapshotId === row.snapshot_id && responseSnapshot === row.snapshot_id && envelope.records
          : envelope.status === 200 && !envelope.snapshotId && envelope.records === undefined && envelope.response;
        if (!row || envelope.request?.input?.length !== 1 || group?.url !== row.group_url ||
            group.start_date !== job.start_date || group.end_date !== job.end_date ||
            envelope.request?.limit_per_input !== row.cap || (group.num_of_posts !== undefined && group.num_of_posts !== row.cap) ||
            !Array.isArray(records) || records.length !== row.records_received) {
          throw new Error('Bright Data raw request identity or response mismatch');
        }
        byId.delete(row.request_id);
      }
    } };
  } finally {
    db.close();
  }
}
