import type { DatabaseSync } from 'node:sqlite';

export const BRIGHTDATA_DATASET_ID = 'gd_lz11l67o2cb3r0lkj3';
export const ALLOCATIONS = { primary: 3000, secondary: 750, community: 750, reserve: 500 } as const;
export type BrightDataBucket = keyof typeof ALLOCATIONS;
export type ReservationState = 'reserved' | 'accepted' | 'ambiguous' | 'completed' | 'failed' | 'over_limit';
/** Raised only after an over-limit response has been durably recorded. */
export class BrightDataReservationExceededError extends Error {
  constructor() {
    super('Provider exceeded Bright Data reservation; further POSTs blocked');
  }
}
const PROOF_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface ProviderProof {
  accountingMode?: 'provider' | 'local_reserved' | 'local_counted';
  month: string;
  accountRef: string;
  cap: number;
  used: number;
  observedAt: string;
  evidenceRef: string;
  datasetId: string;
  maxCreditsPerRecord: number;
  hardCapVerified: boolean;
  limitVerified: boolean;
  freeCapVerified: boolean;
  billingPeriodVerified: boolean;
  /** Explicit evidence that contradicted acquisition limits have been independently re-established. */
  acquisitionRevalidationRef?: string;
}

interface Reservation {
  requestId: string;
  jobId: string;
  runId: string;
  groupUrl: string;
  bucket: BrightDataBucket;
  cap: number;
}
interface ReservationRow {
  request_id: string;
  month: string;
  bucket: BrightDataBucket;
  cap: number;
  state: ReservationState;
  billed_credits: number | null;
  updated_at: string;
  created_at: string;
  job_id: string;
  run_id: string;
  group_url: string;
  snapshot_id: string | null;
  records_received: number | null;
}

function localDay(now: Date): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Phnom_Penh', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}
export function monthlyPeriod(now = new Date()): string { return localDay(now).slice(0, 7); }
function validInteger(value: number): boolean { return Number.isSafeInteger(value) && value >= 0; }

/** Parse explicit ISO instants without the calendar rollover accepted by Date.parse. */
export function parseBrightDataTimestamp(value: unknown): number {
  if (typeof value !== 'string') return NaN;
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!parts) return NaN;
  const [year, month, day, hour, minute, second] = parts.slice(1).map(part => Number(part ?? 0));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month-1] || hour > 23 || minute > 59 || second > 59) return NaN;
  return Date.parse(value);
}

function quotaTableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

/** Financial settlement does not repair the provider's contradicted acquisition limits. */
export function brightDataAcquisitionInterlock(db: DatabaseSync, month: string, cutoff?: number) {
  const incidents = db.prepare(`SELECT updated_at AS at FROM brightdata_quota_requests
    WHERE month<=? AND (state='over_limit' OR records_received>cap OR billed_credits>cap)`).all(month);
  if (quotaTableExists(db, 'brightdata_quota_observations')) {
    incidents.push(...db.prepare(`SELECT observed_at AS at FROM brightdata_quota_observations
      WHERE month<=? AND provider_used>provider_cap`).all(month));
  }
  // Also cover legacy ledgers that predate the observation history.
  incidents.push(...db.prepare(`SELECT observed_at AS at FROM brightdata_quota_months
    WHERE month<=? AND provider_used>provider_cap`).all(month));
  const incidentTimes = incidents.map(row => parseBrightDataTimestamp(row.at))
    .filter(time => cutoff === undefined || !Number.isFinite(time) || time <= cutoff);
  const latestIncident = incidentTimes.reduce((latest, time) => Math.max(latest, Number.isFinite(time) ? time : Infinity), -Infinity);
  const reviews = quotaTableExists(db, 'brightdata_acquisition_revalidations')
    ? db.prepare(`SELECT observed_at FROM brightdata_acquisition_revalidations WHERE month<=? AND length(trim(evidence_ref))>0`).all(month) : [];
  const latestReview = reviews.map(row => parseBrightDataTimestamp(row.observed_at))
    .filter(time => Number.isFinite(time) && (cutoff === undefined || time <= cutoff))
    .reduce((latest, time) => Math.max(latest, time), -Infinity);
  return { blocked: incidentTimes.length > 0 && latestReview <= latestIncident, latestIncident };
}

export interface ScheduledWindow {
  key: string;
  day: string;
  hour: number;
  bucket: BrightDataBucket;
  budget: number;
  phase: 'calibration' | 'regular';
  rotation: number;
}
export function scheduledWindows(now: Date): ScheduledWindow[] {
  const day = localDay(now);
  const [year, month, date] = day.split('-').map(Number);
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const bucket = date % 2 ? 'secondary' : 'community';
  const daytimeCount = bucket === 'secondary' ? Math.ceil(days / 2) : Math.floor(days / 2);
  return [9, 13, 18].map(hour => ({
    key: `${day}T${String(hour).padStart(2, '0')}:00+07:00`, day, hour,
    bucket: hour === 13 ? bucket : 'primary',
    budget: hour === 13 ? Math.floor(ALLOCATIONS[bucket] / daytimeCount) : Math.floor(ALLOCATIONS.primary / (days * 2)),
    phase: date <= 7 ? 'calibration' : 'regular', rotation: Math.floor((date - 1) / 2),
  }));
}

/** The same control DB is used by every paid entry point. All reservations are conservative until provider reconciliation. */
export class BrightDataQuota {
  constructor(private readonly db: DatabaseSync, initialize = true) {
    if (!initialize) return; // The operator CLI opens an existing, initialized ledger.
    db.exec(`
      CREATE TABLE IF NOT EXISTS brightdata_quota_months (
        month TEXT PRIMARY KEY, account_ref TEXT NOT NULL, provider_cap INTEGER NOT NULL,
        provider_used INTEGER NOT NULL, observed_at TEXT NOT NULL, evidence_ref TEXT NOT NULL,
        dataset_id TEXT NOT NULL, max_credits_per_record INTEGER NOT NULL,
        hard_cap_verified INTEGER NOT NULL, limit_verified INTEGER NOT NULL,
        free_cap_verified INTEGER NOT NULL DEFAULT 0, billing_period_verified INTEGER NOT NULL DEFAULT 0,
        accounting_mode TEXT NOT NULL DEFAULT 'provider'
      );
      CREATE TABLE IF NOT EXISTS brightdata_quota_requests (
        request_id TEXT PRIMARY KEY, month TEXT NOT NULL, job_id TEXT NOT NULL, run_id TEXT NOT NULL,
        group_url TEXT NOT NULL, bucket TEXT NOT NULL, cap INTEGER NOT NULL, state TEXT NOT NULL,
        records_received INTEGER, snapshot_id TEXT, billed_credits INTEGER, reconciliation_ref TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS brightdata_quota_month_bucket ON brightdata_quota_requests(month,bucket);
      CREATE TABLE IF NOT EXISTS brightdata_quota_observations (
        month TEXT NOT NULL, observed_at TEXT NOT NULL, provider_used INTEGER NOT NULL,
        provider_cap INTEGER NOT NULL, evidence_ref TEXT NOT NULL,
        PRIMARY KEY(month, observed_at)
      );
      CREATE TABLE IF NOT EXISTS brightdata_acquisition_revalidations (
        month TEXT NOT NULL, observed_at TEXT NOT NULL, evidence_ref TEXT NOT NULL,
        PRIMARY KEY(month, observed_at)
      );
      CREATE TABLE IF NOT EXISTS brightdata_schedule_windows (
        window_key TEXT PRIMARY KEY, day TEXT NOT NULL, hour INTEGER NOT NULL, bucket TEXT NOT NULL,
        phase TEXT NOT NULL, budget INTEGER NOT NULL, status TEXT NOT NULL,
        job_id TEXT, reason TEXT, updated_at TEXT NOT NULL
      );
    `);
    this.transaction(() => {
      const columns = db.prepare('PRAGMA table_info(brightdata_quota_months)').all();
      for (const name of ['free_cap_verified', 'billing_period_verified']) {
        if (!columns.some(column => column.name === name)) {
          db.exec(`ALTER TABLE brightdata_quota_months ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`);
        }
      }
      if (!columns.some(column => column.name === 'accounting_mode')) {
        db.exec("ALTER TABLE brightdata_quota_months ADD COLUMN accounting_mode TEXT NOT NULL DEFAULT 'provider'");
      }
    });
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  private proof(month: string, inherit = false): ProviderProof | undefined {
    const columns = this.db.prepare('PRAGMA table_info(brightdata_quota_months)').all();
    const optionalColumn = (name: string, fallback: string) => columns.some(column => column.name === name) ? name : fallback;
    const row = this.db.prepare(`SELECT month,account_ref AS accountRef,provider_cap AS cap,provider_used AS used,
      observed_at AS observedAt,evidence_ref AS evidenceRef,dataset_id AS datasetId,max_credits_per_record AS maxCreditsPerRecord,
      hard_cap_verified AS hardCapVerified,limit_verified AS limitVerified,
      ${optionalColumn('free_cap_verified','0')} AS freeCapVerified,${optionalColumn('billing_period_verified','0')} AS billingPeriodVerified,
      ${optionalColumn('accounting_mode',"'provider'")} AS accountingMode FROM brightdata_quota_months WHERE month<=? ORDER BY month DESC LIMIT 1`).get(month);
    if (row && row.month !== month) {
      if (!inherit || row.accountingMode !== 'local_counted') return undefined;
      row.month = month;
      row.used = 0;
    }
    return row ? { ...row, hardCapVerified: row.hardCapVerified === 1, limitVerified: row.limitVerified === 1,
      freeCapVerified: row.freeCapVerified === 1, billingPeriodVerified: row.billingPeriodVerified === 1 } as unknown as ProviderProof : undefined;
  }

  private validEvidence(proof: ProviderProof): boolean {
    const mode = proof.accountingMode ?? 'provider';
    const validMode = (mode === 'provider' && proof.hardCapVerified === true) ||
      (mode === 'local_reserved' && proof.hardCapVerified === false) ||
      (mode === 'local_counted' && proof.hardCapVerified === false && proof.cap === 5000);
    return /^\d{4}-(0[1-9]|1[0-2])$/.test(proof.month) &&
      typeof proof.accountRef === 'string' && proof.accountRef.trim().length > 0 &&
      typeof proof.evidenceRef === 'string' && proof.evidenceRef.trim().length > 0 &&
      Number.isFinite(parseBrightDataTimestamp(proof.observedAt)) &&
      proof.datasetId === BRIGHTDATA_DATASET_ID && validMode && (mode === 'local_counted' || (proof.limitVerified === true &&
      proof.freeCapVerified === true && proof.billingPeriodVerified === true)) &&
      proof.maxCreditsPerRecord === 1 && validInteger(proof.cap) && proof.cap > 0 && proof.cap <= 5000 &&
      validInteger(proof.used);
  }

  private validProof(proof: ProviderProof | undefined, now: Date): proof is ProviderProof {
    if (!proof || !this.validEvidence(proof) || !Number.isFinite(now.getTime())) return false;
    const age = now.getTime() - Date.parse(proof.observedAt);
    return proof.month === monthlyPeriod(now) && age >= 0 &&
      (proof.accountingMode === 'local_counted' ||
        ((proof.accountingMode === 'local_reserved' || age <= PROOF_MAX_AGE_MS) &&
          monthlyPeriod(new Date(proof.observedAt)) === proof.month));
  }

  /** Legacy proof timestamps may contain offsets. Preserve distinct evidence and
   * collapse only identical observations before using lexical UTC ordering. */
  private normalizeObservations(month: string): void {
    const rows = this.db.prepare('SELECT observed_at,provider_used,provider_cap,evidence_ref FROM brightdata_quota_observations WHERE month=?').all(month);
    const canonical = new Map<string, typeof rows[number]>();
    for (const row of rows) {
      const time = parseBrightDataTimestamp(row.observed_at);
      if (!Number.isFinite(time)) throw new Error('Invalid stored provider observation timestamp');
      const instant = new Date(time).toISOString();
      const existing = canonical.get(instant);
      if (existing && (existing.provider_used !== row.provider_used || existing.provider_cap !== row.provider_cap || existing.evidence_ref !== row.evidence_ref)) {
        throw new Error('Conflicting provider observation');
      }
      canonical.set(instant, row);
    }
    if (rows.length === canonical.size && rows.every(row => canonical.has(String(row.observed_at)))) return;
    this.db.prepare('DELETE FROM brightdata_quota_observations WHERE month=?').run(month);
    const insert = this.db.prepare('INSERT INTO brightdata_quota_observations VALUES(?,?,?,?,?)');
    for (const [instant, row] of canonical) insert.run(month, instant, row.provider_used, row.provider_cap, row.evidence_ref);
  }

  /** Operator-supplied evidence must establish the free cap, actual usage and dataset billing/limit semantics.
   * Final billing is an explicit operator attestation of request-level charge and period, including final noncharge.
   * Each reconciled amount must also be covered by the provider usage observation; no row-count inference. */
  recordProof(proof: ProviderProof, now = new Date(), settlements: Array<{ requestId: string; credits: number; evidenceRef: string; finalBilling?: boolean }> = []): void {
    const observation = new Date(proof.observedAt);
    if (!this.validEvidence(proof) || !Number.isFinite(now.getTime()) || observation > now ||
        proof.month > monthlyPeriod(observation)) {
      throw new Error('Invalid Bright Data provider proof');
    }
    // Historical evidence can close old reservations but cannot enable new POSTs.
    if (proof.month === monthlyPeriod(now) && !this.validProof(proof, now)) throw new Error('Invalid Bright Data provider proof');
    proof = { ...proof, observedAt: observation.toISOString() };
    if (proof.accountingMode === 'local_counted') {
      if (settlements.length || proof.acquisitionRevalidationRef || proof.month !== monthlyPeriod(now) ||
          proof.month !== monthlyPeriod(observation) || proof.limitVerified || proof.freeCapVerified || proof.billingPeriodVerified) {
        throw new Error('Invalid owner-approved local quota configuration');
      }
      this.transaction(() => {
        const existing = this.proof(proof.month, true);
        const account = this.db.prepare('SELECT account_ref FROM brightdata_quota_months LIMIT 1').get();
        if (account && account.account_ref !== proof.accountRef) throw new Error('Bright Data account identity changed');
        if (existing?.accountingMode === 'local_counted' || this.db.prepare('SELECT 1 FROM brightdata_quota_requests WHERE month=? LIMIT 1').get(proof.month)) {
          throw new Error('Local quota configuration already exists or month contains requests');
        }
        this.db.prepare(`INSERT OR REPLACE INTO brightdata_quota_months
          (month,account_ref,provider_cap,provider_used,observed_at,evidence_ref,dataset_id,max_credits_per_record,
           hard_cap_verified,limit_verified,free_cap_verified,billing_period_verified,accounting_mode)
          VALUES (?,?,?,?,?,?,?,?,0,0,0,0,'local_counted')`).run(proof.month,proof.accountRef,proof.cap,proof.used,
          proof.observedAt,proof.evidenceRef,proof.datasetId,proof.maxCreditsPerRecord);
      });
      return;
    }
    this.transaction(() => {
      const previous = this.proof(proof.month);
      if (this.proof(proof.month, true)?.accountingMode === 'local_counted') throw new Error('Local quota policy already active');
      if (previous && !Number.isFinite(parseBrightDataTimestamp(previous.observedAt))) throw new Error('Invalid stored provider proof timestamp');
      const account = this.db.prepare('SELECT account_ref FROM brightdata_quota_months LIMIT 1').get();
      if (account && account.account_ref !== proof.accountRef) throw new Error('Bright Data account identity changed');
      if (previous && (proof.used < previous.used || Date.parse(proof.observedAt) < Date.parse(previous.observedAt))) {
        throw new Error('Provider usage evidence moved backwards');
      }
      this.normalizeObservations(proof.month);
      // Preserve the last legacy observation before replacing the monthly row.
      // Its cap may have been exceeded even when the new proof raises the cap.
      if (previous) {
        const previousInstant = new Date(previous.observedAt).toISOString();
        const stored = this.db.prepare('SELECT provider_used,provider_cap,evidence_ref FROM brightdata_quota_observations WHERE month=? AND observed_at=?').get(proof.month, previousInstant);
        if (stored && (stored.provider_used !== previous.used || stored.provider_cap !== previous.cap || stored.evidence_ref !== previous.evidenceRef)) {
          throw new Error('Conflicting provider observation');
        }
        this.db.prepare('INSERT OR IGNORE INTO brightdata_quota_observations VALUES(?,?,?,?,?)').run(
          proof.month, previousInstant, previous.used, previous.cap, previous.evidenceRef);
      }
      if (previous && Date.parse(previous.observedAt) === observation.getTime() &&
          (previous.used !== proof.used || previous.cap !== proof.cap || previous.evidenceRef !== proof.evidenceRef)) {
        throw new Error('Conflicting provider observation');
      }
      const priorObservation = this.db.prepare('SELECT provider_used,provider_cap,evidence_ref FROM brightdata_quota_observations WHERE month=? AND observed_at=?').get(proof.month,proof.observedAt);
      if (priorObservation && (priorObservation.provider_used !== proof.used || priorObservation.provider_cap !== proof.cap || priorObservation.evidence_ref !== proof.evidenceRef)) {
        throw new Error('Conflicting provider observation');
      }
      this.db.prepare('INSERT OR IGNORE INTO brightdata_quota_observations VALUES(?,?,?,?,?)').run(
        proof.month,proof.observedAt,proof.used,proof.cap,proof.evidenceRef);
      const seen = new Set<string>();
      const hasJobs = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='brightdata_jobs'").get();
      for (const item of settlements) {
        const row = this.db.prepare('SELECT * FROM brightdata_quota_requests WHERE request_id=?').get(item.requestId) as unknown as ReservationRow | undefined;
        const job = row && hasJobs ? this.db.prepare('SELECT status FROM brightdata_jobs WHERE id=?').get(row.job_id) : undefined;
        const created = row ? parseBrightDataTimestamp(row.created_at) : NaN;
        const updated = row ? parseBrightDataTimestamp(row.updated_at) : NaN;
        if (!row || row.month !== proof.month || row.billed_credits !== null || seen.has(item.requestId) ||
            (job?.status === 'collecting' && ['reserved','ambiguous','accepted','over_limit'].includes(row.state)) ||
            !['completed', 'failed', 'ambiguous', 'reserved', 'over_limit'].includes(row.state) ||
            typeof item.evidenceRef !== 'string' || !item.evidenceRef.trim() || item.finalBilling !== true ||
            !validInteger(item.credits) ||
            !Number.isFinite(created) || !Number.isFinite(updated) || updated < created || updated > observation.getTime()) {
          throw new Error('Invalid provider reconciliation');
        }
        const before = this.db.prepare('SELECT provider_used FROM brightdata_quota_observations WHERE month=? AND observed_at<=? ORDER BY observed_at DESC LIMIT 1').get(row.month,new Date(created).toISOString());
        if (!before || item.credits > proof.used - Number(before.provider_used)) throw new Error('Provider usage does not cover request reconciliation');
        seen.add(item.requestId);
        this.db.prepare(`UPDATE brightdata_quota_requests SET billed_credits=?,reconciliation_ref=?,
          state=CASE WHEN state IN ('ambiguous','reserved') THEN 'failed' ELSE state END,updated_at=? WHERE request_id=?`).run(
          item.credits, item.evidenceRef, now.toISOString(), item.requestId);
      }
      const observations = this.db.prepare('SELECT observed_at,provider_used FROM brightdata_quota_observations WHERE month=? ORDER BY observed_at').all(proof.month);
      const settled = this.db.prepare('SELECT created_at,billed_credits FROM brightdata_quota_requests WHERE month=? AND billed_credits IS NOT NULL').all(proof.month)
        .map(row => ({created:parseBrightDataTimestamp(row.created_at), credits:Number(row.billed_credits)}));
      if (settled.some(row => !Number.isFinite(row.created) || !validInteger(row.credits))) throw new Error('Invalid stored provider reconciliation');
      // Every suffix of the observed usage history must cover all settlements for
      // requests created in that suffix. Earlier usage cannot fund later requests.
      for (const [index, entry] of observations.entries()) {
        const instant = parseBrightDataTimestamp(entry.observed_at);
        const credits = settled.reduce((sum, row) => sum + (index === 0 || row.created >= instant ? row.credits : 0), 0);
        if (credits > proof.used - Number(entry.provider_used)) throw new Error('Provider usage does not cover reconciliation');
      }
      this.db.prepare(`INSERT INTO brightdata_quota_months
        (month,account_ref,provider_cap,provider_used,observed_at,evidence_ref,dataset_id,max_credits_per_record,
         hard_cap_verified,limit_verified,free_cap_verified,billing_period_verified,accounting_mode) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(month) DO UPDATE SET provider_cap=excluded.provider_cap,provider_used=excluded.provider_used,
        observed_at=excluded.observed_at,evidence_ref=excluded.evidence_ref,dataset_id=excluded.dataset_id,
        max_credits_per_record=excluded.max_credits_per_record,hard_cap_verified=excluded.hard_cap_verified,
        limit_verified=excluded.limit_verified,free_cap_verified=excluded.free_cap_verified,
        billing_period_verified=excluded.billing_period_verified,accounting_mode=excluded.accounting_mode`).run(proof.month,proof.accountRef,proof.cap,proof.used,proof.observedAt,
        proof.evidenceRef,proof.datasetId,proof.maxCreditsPerRecord,Number(proof.hardCapVerified),1,1,1,proof.accountingMode ?? 'provider');
      if (proof.acquisitionRevalidationRef !== undefined) {
        const incident = brightDataAcquisitionInterlock(this.db, proof.month);
        const unsettled = this.db.prepare(`SELECT 1 FROM brightdata_quota_requests WHERE month<=?
          AND billed_credits IS NULL AND (state='over_limit' OR records_received>cap) LIMIT 1`).get(proof.month);
        const reference = typeof proof.acquisitionRevalidationRef === 'string' ? proof.acquisitionRevalidationRef.trim() : '';
        const reused = this.db.prepare('SELECT evidence_ref FROM brightdata_acquisition_revalidations').all()
          .some(row => String(row.evidence_ref).trim() === reference);
        if (!reference || reused ||
            !incident.blocked || unsettled || proof.month !== monthlyPeriod(now) || proof.used > proof.cap ||
            observation.getTime() <= incident.latestIncident) {
          throw new Error('Invalid Bright Data acquisition revalidation; resolve the incident and provide fresh acquisition evidence');
        }
        this.db.prepare('INSERT INTO brightdata_acquisition_revalidations VALUES(?,?,?)').run(
          proof.month, proof.observedAt, reference);
      }
    });
  }

  summary(month: string, now = new Date()) {
    const proof = this.proof(month, true);
    const rows = this.db.prepare('SELECT * FROM brightdata_quota_requests WHERE month=?').all(month) as unknown as ReservationRow[];
    // Until billing attribution is final, a previous month's outstanding request
    // could consume this month's credits even after its retrieval has terminated.
    const oldRows = this.db.prepare('SELECT * FROM brightdata_quota_requests WHERE month<? AND billed_credits IS NULL').all(month) as unknown as ReservationRow[];
    const modes = new Map<string, ProviderProof['accountingMode']>([[month, proof?.accountingMode]]);
    const locallyCounted = (row: ReservationRow) => {
      if (!modes.has(row.month)) modes.set(row.month, this.proof(row.month, true)?.accountingMode);
      return modes.get(row.month) === 'local_counted';
    };
    const carryover = oldRows.filter(row => !(locallyCounted(row) && ['completed','failed'].includes(row.state)));
    const exposure = (row: ReservationRow) => locallyCounted(row) && row.state === 'completed' && row.records_received !== null
      ? row.records_received : Math.max(row.cap, row.records_received ?? 0);
    const unaccountedCredits = [...rows, ...carryover].reduce((sum,row) => sum + (row.billed_credits === null ? exposure(row) : 0), 0);
    const buckets = Object.fromEntries(Object.entries(ALLOCATIONS).map(([bucket,allocation]) => {
      const charged = rows.filter(row => row.bucket === bucket).reduce((sum,row) => sum + (row.billed_credits ?? exposure(row)),0);
      return [bucket,{ allocation, charged, remaining: Math.max(0,allocation-charged) }];
    })) as Record<BrightDataBucket,{allocation:number;charged:number;remaining:number}>;
    const unresolved = carryover.length + rows.filter(row => row.billed_credits === null && ['reserved','accepted','ambiguous','over_limit'].includes(row.state)).length;
    const acquisitionBlocked = brightDataAcquisitionInterlock(this.db, month).blocked;
    return { month, providerCap: proof?.cap ?? null, providerUsed: proof?.accountingMode === 'local_counted' ? null : proof?.used ?? null,
      localBaseline: proof?.accountingMode === 'local_counted' ? proof.used : null,
      accountingMode: proof?.accountingMode ?? null, hardCapVerified: proof?.hardCapVerified ?? false,
      observedAt: proof?.observedAt ?? null, proofValid: !acquisitionBlocked && this.validProof(proof, now), acquisitionBlocked, unaccountedCredits,
      remaining: proof ? Math.max(0,proof.cap-proof.used-unaccountedCredits) : null, buckets, unresolved };
  }

  assertAvailable(bucket: BrightDataBucket, cap: number, now = new Date()): void {
    const summary = this.summary(monthlyPeriod(now), now);
    if (!summary.proofValid && !summary.acquisitionBlocked) throw new Error('Missing or stale Bright Data provider proof');
    if (summary.unresolved) throw new Error('Unresolved Bright Data POST or snapshot; review/recover before a new POST');
    if (summary.acquisitionBlocked) throw new Error('Bright Data acquisition blocked: renewed provider proof required');
    if (!validInteger(cap) || cap === 0 || !Object.hasOwn(ALLOCATIONS,bucket)) throw new Error('Invalid Bright Data reservation');
    if (cap > summary.buckets[bucket].remaining) throw new Error('Bright Data allocation exhausted');
    if (summary.remaining === null || cap > summary.remaining) throw new Error('Bright Data provider quota exhausted');
  }

  reserve(input: Reservation, now = new Date(), jobBudget?: number, maxRequests?: number, validate?: () => void): void {
    this.transaction(() => {
      validate?.();
      if (this.db.prepare('SELECT 1 FROM brightdata_quota_requests WHERE request_id=?').get(input.requestId)) throw new Error('Bright Data request already reserved');
      this.assertAvailable(input.bucket,input.cap,now);
      if (jobBudget !== undefined && maxRequests !== undefined) {
        const totals = this.db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(cap),0) AS cap FROM brightdata_quota_requests WHERE job_id=?').get(input.jobId)!;
        if (Number(totals.n) >= maxRequests || Number(totals.cap) + input.cap > jobBudget) throw new Error('Bright Data job budget exhausted');
        if (this.db.prepare('SELECT 1 FROM brightdata_quota_requests WHERE job_id=? AND group_url=?').get(input.jobId,input.groupUrl)) throw new Error('Bright Data group already reserved for job');
      }
      this.db.prepare(`INSERT INTO brightdata_quota_requests
        (request_id,month,job_id,run_id,group_url,bucket,cap,state,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,'reserved',?,?)`).run(input.requestId,monthlyPeriod(now),input.jobId,input.runId,input.groupUrl,
        input.bucket,input.cap,now.toISOString(),now.toISOString());
    });
  }

  finish(requestId: string, state: Exclude<ReservationState,'reserved'>, records: number | null, snapshotId: string | null, now = new Date()): void {
    const row = this.db.prepare('SELECT * FROM brightdata_quota_requests WHERE request_id=?').get(requestId) as unknown as ReservationRow | undefined;
    if (!row || !['reserved','accepted','ambiguous'].includes(row.state)) throw new Error('Bright Data reservation is not open');
    if (records !== null && !validInteger(records)) throw new Error('Invalid Bright Data record count');
    const actualState = records !== null && records > row.cap ? 'over_limit' : state;
    this.db.prepare(`UPDATE brightdata_quota_requests SET state=?,records_received=?,snapshot_id=COALESCE(?,snapshot_id),
      updated_at=? WHERE request_id=? AND state IN ('reserved','accepted','ambiguous')`).run(actualState,records,snapshotId,now.toISOString(),requestId);
    if (actualState === 'over_limit') throw new BrightDataReservationExceededError();
  }

  openRequests(): ReservationRow[] {
    return this.db.prepare("SELECT * FROM brightdata_quota_requests WHERE state IN ('reserved','accepted','ambiguous') ORDER BY created_at").all() as unknown as ReservationRow[];
  }

  request(requestId: string): ReservationRow | undefined {
    return this.db.prepare('SELECT * FROM brightdata_quota_requests WHERE request_id=?').get(requestId) as unknown as ReservationRow | undefined;
  }

  hasJobRequests(jobId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM brightdata_quota_requests WHERE job_id=?').get(jobId);
  }

  hasRequest(requestId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM brightdata_quota_requests WHERE request_id=?').get(requestId);
  }
}
