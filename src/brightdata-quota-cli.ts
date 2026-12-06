import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { BrightDataQuota, monthlyPeriod } from './services/brightdata-quota';

const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const reference = z.string().trim().min(1).max(2048);
const evidenceSchema = z.object({
  proof: z.object({
    accountingMode: z.enum(['provider', 'local_reserved', 'local_counted']).optional(),
    month: monthSchema,
    accountRef: reference,
    cap: z.number().int(),
    used: z.number().int(),
    observedAt: z.string().datetime({ offset: true }),
    evidenceRef: reference,
    datasetId: reference,
    maxCreditsPerRecord: z.number().int(),
    hardCapVerified: z.boolean(),
    limitVerified: z.boolean(),
    freeCapVerified: z.boolean(),
    billingPeriodVerified: z.boolean(),
    acquisitionRevalidationRef: reference.optional(),
  }).strict(),
  settlements: z.array(z.object({
    requestId: reference,
    credits: z.number().int(),
    evidenceRef: reference,
    finalBilling: z.boolean().optional(),
  }).strict()).max(5000).default([]),
}).strict();

const MAX_EVIDENCE_BYTES = 1024 * 1024;
const usage = 'Usage: brightdata-quota-cli status CONTROL_DB [YYYY-MM] | record CONTROL_DB EVIDENCE_JSON';

function readEvidence(file: string) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > MAX_EVIDENCE_BYTES) throw new Error('Invalid evidence file size or type');
  const input = fs.readFileSync(file, 'utf8');
  if (Buffer.byteLength(input) > MAX_EVIDENCE_BYTES) throw new Error('Evidence exceeds size limit');
  const result = evidenceSchema.safeParse(JSON.parse(input));
  if (!result.success) throw new Error('Invalid evidence document');
  return result.data;
}

/** Explicit file paths avoid creating or writing a different control database by accident. */
export function runBrightDataQuotaCommand(args: string[], now = new Date()) {
  const [command, dbPath, argument] = args;
  if (!dbPath || args.length > 3 || (command !== 'status' && command !== 'record') ||
      (command === 'record' && !argument)) throw new Error(usage);
  if (!fs.statSync(dbPath).isFile()) throw new Error('Control database must be an existing file');
  const evidence = command === 'record' ? readEvidence(argument) : undefined;
  const month = monthSchema.parse(evidence?.proof.month ?? argument ?? monthlyPeriod(now));
  const db = new DatabaseSync(dbPath, { readOnly: command === 'status' });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const existing = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('brightdata_quota_months','brightdata_quota_requests')").get();
    if (existing?.n !== 2) throw new Error('Control database must contain an initialized Bright Data ledger');
    const quota = new BrightDataQuota(db, command === 'record');
    if (evidence) quota.recordProof(evidence.proof, now, evidence.settlements);
    db.exec('BEGIN');
    const summary = quota.summary(month, now);
    const modeColumn = db.prepare('PRAGMA table_info(brightdata_quota_months)').all().some(column => column.name === 'accounting_mode') ? 'accounting_mode' : "'provider'";
    const requests = db.prepare(`SELECT request_id, month, job_id, run_id, group_url, bucket, cap, state,
      records_received, snapshot_id, created_at, updated_at FROM brightdata_quota_requests
      WHERE month<=? AND billed_credits IS NULL AND NOT (state IN ('completed','failed') AND
        COALESCE((SELECT ${modeColumn} FROM brightdata_quota_months m WHERE m.month<=brightdata_quota_requests.month ORDER BY m.month DESC LIMIT 1),'provider')='local_counted')
      ORDER BY created_at, request_id`).all(month);
    const unresolvedMonths = db.prepare(`SELECT month, COUNT(*) AS count FROM brightdata_quota_requests
      WHERE billed_credits IS NULL AND (month<? OR (month=? AND state IN ('reserved','accepted','ambiguous','over_limit')))
      AND NOT (state IN ('completed','failed') AND COALESCE((SELECT ${modeColumn} FROM brightdata_quota_months m WHERE m.month<=brightdata_quota_requests.month ORDER BY m.month DESC LIMIT 1),'provider')='local_counted')
      GROUP BY month ORDER BY month`).all(month,month);
    db.exec('COMMIT');
    return { summary, requests, unresolvedMonths };
  } finally {
    db.close();
  }
}

if (require.main === module) {
  try {
    console.log(JSON.stringify(runBrightDataQuotaCommand(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Bright Data quota command failed');
    process.exitCode = 1;
  }
}
