import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { RawListing } from './schemas';
import { khmer24RawListingSchema } from './khmer24-batch-schema';
import { flushFacebookOutbox, queueFacebookBatch } from './facebook-outbox';
import { KHMER24_BATCH_TARGET } from './khmer24-outbox';
import { KHMER24_MAX_LISTINGS, KHMER24_RETENTION_MS, KHMER24_RUN_SUMMARY_PATH, KHMER24_WINDOWS,
  khmer24RunAckSchema, khmer24RunSummarySchema, type Khmer24RunSummary } from './khmer24-run-summary';

const localClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Phnom_Penh', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const RETRY_MINUTES = [5, 10, 15];
const MAX_PENDING = 32;
const MAX_RESULT_BYTES = 16 * 1024 * 1024;
const DELIVERY_TIMEOUT_MS = 180_000;

export function dueKhmer24Windows(now: Date): string[] {
  const parts = Object.fromEntries(localClock.formatToParts(now).map(part => [part.type, part.value]));
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  const time = `${parts.hour}:${parts.minute}`;
  // Recover today's missed slots during daytime/evening only.
  if (time < '09:00' || time >= '21:00') return [];
  return KHMER24_WINDOWS.filter(window => window <= time).map(window => `${day}T${window}`);
}

interface TickOptions {
  directory: string;
  url: string;
  token: string;
  collect: () => Promise<RawListing[]>;
  transport?: typeof fetch;
  now?: Date;
  signal?: AbortSignal;
}
interface Run {
  summary: Khmer24RunSummary;
  phase: 'collecting' | 'staging' | 'queued' | 'summary' | 'done';
  listings?: RawListing[];
  pendingBatches?: Record<string, string>;
  nextAttempt: number;
  consecutiveFailures: number;
}

function runOutbox(directory: string, runId: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T(?:09|13|18):00$/.test(runId)) throw new Error('Invalid persisted Khmer24 run ID');
  return path.join(directory, 'outbox', runId);
}

function save(db: DatabaseSync, run: Run): void {
  db.prepare('INSERT OR REPLACE INTO runs VALUES (?, ?)').run(run.summary.runId, JSON.stringify(run));
}

function restorePendingBatches(outbox: string, pending: Record<string, string>): void {
  fs.mkdirSync(outbox, { recursive: true, mode: 0o700 });
  for (const file of fs.readdirSync(outbox)) {
    if (!Object.hasOwn(pending, file)) fs.rmSync(path.join(outbox, file), { force: true });
  }
  for (const [file, payload] of Object.entries(pending)) {
    if (!/^\d+-[0-9a-f-]{36}\.json$/.test(file)) throw new Error('Invalid persisted Khmer24 batch filename');
    const filename = path.join(outbox, file);
    if (fs.existsSync(filename) && fs.readFileSync(filename, 'utf8') === payload) continue;
    const temporary = filename + '.tmp';
    fs.writeFileSync(temporary, payload, { mode: 0o600 });
    fs.renameSync(temporary, filename);
  }
}

function retry(run: Run, now: number): void {
  const minutes = RETRY_MINUTES[run.consecutiveFailures] ?? 60;
  run.consecutiveFailures++;
  run.nextAttempt = now + minutes * 60_000;
}

function openState(directory: string): DatabaseSync {
  const filename = path.join(directory, 'schedule.sqlite');
  const db = new DatabaseSync(filename);
  fs.chmodSync(filename, 0o600);
  db.exec('PRAGMA synchronous = FULL; CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, state TEXT NOT NULL)');
  return db;
}

// Shared durable batch transport receives a bounded synthetic Response after
// reading the real response, so its existing complete-ACK check still applies.
export function boundedKhmer24Transport(transport: typeof fetch, signal?: AbortSignal): typeof fetch {
  return async (url, init) => {
    const requestSignal = signal && init?.signal ? AbortSignal.any([signal, init.signal]) : signal ?? init?.signal;
    requestSignal?.throwIfAborted();
    const response = await transport(url, { ...init, signal: requestSignal, redirect: 'error' });
    if (!response.ok || response.redirected) {
      await response.body?.cancel();
      return new Response(null, { status: response.redirected ? 502 : response.status });
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Missing Khmer24 acknowledgement');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 8192) throw new Error('Oversized Khmer24 acknowledgement');
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    return new Response(Buffer.concat(chunks), { status: response.status });
  };
}

async function deliver(db: DatabaseSync, run: Run, options: TickOptions, now: number): Promise<void> {
  const transport = boundedKhmer24Transport(options.transport ?? fetch, options.signal);
  const deadline = AbortSignal.timeout(DELIVERY_TIMEOUT_MS);
  const batchTransport = boundedKhmer24Transport(options.transport ?? fetch,
    options.signal ? AbortSignal.any([options.signal, deadline]) : deadline);
  const outbox = runOutbox(options.directory, run.summary.runId);
  let dataFailed = false;
  // Persist the next attempt before outbound I/O as well as after completion.
  // A process killed during transport cannot cause rapid repeat attempts.
  retry(run, now);
  save(db, run);
  if (run.phase === 'staging' || run.phase === 'queued') {
    const acknowledge = (file: string) => {
      if (!run.pendingBatches || !Object.hasOwn(run.pendingBatches, file)) throw new Error('Unknown pending Khmer24 batch');
      const pendingBatches = { ...run.pendingBatches };
      delete pendingBatches[file];
      save(db, { ...run, pendingBatches });
      run.pendingBatches = pendingBatches;
    };
    try {
      if (run.phase === 'staging') {
        // No HTTP is attempted until the durable callback commits the staged
        // state. Any partial files from an interrupted staging may be rebuilt.
        fs.rmSync(outbox, { recursive: true, force: true });
        await queueFacebookBatch(KHMER24_BATCH_TARGET, run.listings!, outbox, options.url, options.token,
          batchTransport, () => {
            // The SQLite transaction remains authoritative until each server ACK.
            // A missing or damaged filesystem copy can be reconstructed exactly.
            const pendingBatches = Object.fromEntries(fs.readdirSync(outbox)
              .filter(file => file.endsWith('.json'))
              .map(file => [file, fs.readFileSync(path.join(outbox, file), 'utf8')]));
            if (!Object.keys(pendingBatches).length) throw new Error('No Khmer24 batches staged');
            const queued: Run = { ...run, phase: 'queued', pendingBatches };
            delete queued.listings;
            save(db, queued);
            run.phase = 'queued';
            run.pendingBatches = pendingBatches;
            delete run.listings;
          }, DELIVERY_TIMEOUT_MS, 'Khmer24', 5, undefined, {
            runId: run.summary.runId, acquiredAt: new Date(run.summary.finishedAtMs).toISOString(),
          }, acknowledge);
      } else {
        if (!run.pendingBatches) throw new Error('Missing durable Khmer24 batch manifest');
        restorePendingBatches(outbox, run.pendingBatches);
        await flushFacebookOutbox(outbox, options.url, options.token, batchTransport, DELIVERY_TIMEOUT_MS, 'Khmer24', acknowledge);
      }
      if (!run.pendingBatches || Object.keys(run.pendingBatches).length) throw new Error('Unacknowledged Khmer24 batches remain');
    } catch {
      dataFailed = true;
      run.summary.delivery = 'error';
      run.summary.deliveryFailures++;
    }
    if (!dataFailed) {
      run.phase = 'summary';
      run.summary.delivery = 'delivered';
      delete run.pendingBatches;
      save(db, run);
    }
  }
  if (options.signal?.aborted) {
    save(db, run);
    return;
  }
  run.summary.revision++;
  save(db, run);
  const summary = khmer24RunSummarySchema.parse(run.summary);
  let summaryFailed = false;
  try {
    const endpoint = new URL(KHMER24_RUN_SUMMARY_PATH, options.url);
    const response = await transport(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${options.token}` },
      body: JSON.stringify(summary), signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error('Khmer24 summary delivery failed');
    const ack = khmer24RunAckSchema.parse(await response.json());
    if (ack.runId !== summary.runId || ack.revision !== summary.revision) throw new Error('Incorrect Khmer24 receipt');
  } catch {
    summaryFailed = true;
    run.summary.summaryFailures++;
  }
  if (dataFailed || summaryFailed) {
    const delay = run.nextAttempt - now;
    run.nextAttempt = (options.now ? now : Date.now()) + delay;
  } else run.phase = 'done';
  save(db, run);
  if (run.phase === 'summary' || run.phase === 'done') {
    fs.rmSync(outbox, { recursive: true, force: true });
  }
}

export async function runKhmer24Tick(options: TickOptions): Promise<void> {
  const url = new URL(options.url);
  if (url.protocol !== 'https:' || url.username || url.password ||
      url.pathname !== '/api/v1/internal/khmer24/ingest' || url.search || url.hash || options.token.length < 32) {
    throw new Error('Invalid Khmer24 authenticated HTTPS endpoint');
  }
  if (options.signal?.aborted) return;
  const now = (options.now ?? new Date()).getTime();
  fs.mkdirSync(options.directory, { recursive: true, mode: 0o700 });
  const lockPath = path.join(options.directory, 'schedule-lock.sqlite');
  const lock = new DatabaseSync(lockPath);
  let db: DatabaseSync | undefined;
  try {
    fs.chmodSync(lockPath, 0o600);
    lock.exec('PRAGMA busy_timeout = 0');
    try { lock.exec('BEGIN IMMEDIATE'); }
    catch (error) {
      if ((error as { errcode?: number }).errcode === 5) return;
      throw error;
    }
    db = openState(options.directory);
    const rows = db.prepare('SELECT state FROM runs ORDER BY id').all() as { state: string }[];
    const runs = rows.map(row => JSON.parse(row.state) as Run);
    for (const run of runs) {
      if (run.phase === 'collecting') {
        run.phase = 'summary';
        run.summary.collectionError = 'interrupted';
        run.summary.finishedAtMs = Math.max(now, run.summary.startedAtMs);
        save(db, run);
      }
      if (run.phase === 'done' || run.phase === 'summary') {
        fs.rmSync(runOutbox(options.directory, run.summary.runId), { recursive: true, force: true });
      }
      if (run.phase === 'done' && Date.parse(run.summary.runId + ':00+07:00') < now - KHMER24_RETENTION_MS) {
        db.prepare('DELETE FROM runs WHERE id = ?').run(run.summary.runId);
      }
    }
    const pending = runs.filter(run => run.phase !== 'done');
    const claimed = new Set(runs.flatMap(run => run.summary.windows));
    const windows = dueKhmer24Windows(new Date(now)).filter(window => !claimed.has(window));
    if (!options.signal?.aborted && windows.length && pending.length < MAX_PENDING) {
      const run: Run = {
        summary: { runId: windows.at(-1)!, windows, revision: 0, startedAtMs: now, finishedAtMs: now, collection: 'error',
          collectionError: 'collector_failed', collected: 0, delivery: 'not_required', deliveryFailures: 0, summaryFailures: 0 },
        phase: 'collecting', nextAttempt: now, consecutiveFailures: 0,
      };
      save(db, run);
      try {
        const listings = await options.collect();
        const finishedAtMs = Math.max(now, options.now ? now : Date.now());
        const valid = Array.isArray(listings) && listings.length <= KHMER24_MAX_LISTINGS &&
          Buffer.byteLength(JSON.stringify(listings)) <= MAX_RESULT_BYTES &&
          listings.every(listing => khmer24RawListingSchema.safeParse(listing).success &&
            Buffer.byteLength(JSON.stringify({ target: KHMER24_BATCH_TARGET, listings: [listing],
              runId: run.summary.runId, acquiredAt: new Date(finishedAtMs).toISOString(),
              batchId: '00000000-0000-4000-8000-000000000000' })) <= 1024 * 1024);
        if (!valid) {
          run.summary.collectionError = 'invalid_result';
        } else {
          run.summary.collection = 'success';
          run.summary.collectionError = null;
          run.summary.collected = listings.length;
          if (listings.length) {
            run.listings = listings;
            run.phase = 'staging';
          }
        }
      } catch {
        run.summary.collectionError = 'collector_failed';
      }
      run.summary.finishedAtMs = Math.max(now, options.now ? now : Date.now());
      if (run.phase === 'collecting') run.phase = 'summary';
      save(db, run);
      pending.push(run);
    }
    const due = pending.find(run => run.nextAttempt <= (options.now ? now : Date.now()));
    if (due && !options.signal?.aborted) await deliver(db, due, options, options.now ? now : Date.now());
  } finally {
    db?.close();
    lock.close();
  }
}
