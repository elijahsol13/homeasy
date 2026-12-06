import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { RawListing } from './schemas';
import type { AppContainer } from '../../container';
import { env } from '../../config/env';
import { ingestFacebookGroupListings } from './facebook-ingestion';

type Group = { name: string; url: string; city?: string };
type BatchAcquisition = { runId: string; acquiredAt: string };
type Batch = { target: Group; listings: RawListing[] } & Partial<BatchAcquisition & { batchId: string }>;
export type BatchSummary = { newSourceItems: number; updatedSourceItems: number; unchangedSourceItems: number; errors: Array<{ message: string }> };
const MAX_BATCH_BYTES = 1024 * 1024;

const emptySummary = (): BatchSummary => ({ newSourceItems: 0, updatedSourceItems: 0, unchangedSourceItems: 0, errors: [] });
const OUTBOX_DIR = path.resolve('data/fb_outbox');
const pendingFlushes = new Map<string, Promise<void>>();
const newListingCallbacks = new Map<string, (listing: RawListing) => void>();

function requireSecureTransport(url: string, token: string, source = 'Facebook'): void {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname))) {
    throw new Error(`${source} ingest URL must use HTTPS`);
  }
  if (token.length < 32) throw new Error(`${source} ingest token must contain at least 32 characters`);
}

export async function flushFacebookOutbox(
  outboxDir: string, url: string, token: string, transport: typeof fetch = fetch,
  timeoutMs = 30_000, source = 'Facebook', onAcknowledged?: (file: string) => void,
): Promise<BatchSummary> {
  requireSecureTransport(url, token, source);
  outboxDir = path.resolve(outboxDir);
  // Serialize flushes for a directory within this process. Each waiter gets
  // its own fresh directory scan, including files queued while another flush ran.
  const previousFlush = pendingFlushes.get(outboxDir);
  let releaseFlush!: () => void;
  const currentFlush = new Promise<void>((resolve) => { releaseFlush = resolve; });
  pendingFlushes.set(outboxDir, currentFlush);
  if (previousFlush) await previousFlush;
  try {
    if (!fs.existsSync(outboxDir)) return emptySummary();
    const combined = emptySummary();
    const files = fs.readdirSync(outboxDir).filter((file) => file.endsWith('.json')).sort();
    for (const file of files) {
      const filePath = path.join(outboxDir, file);
      const batch = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Batch;
      const response = await transport(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(batch), signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error(`${source} batch ingest HTTP ${response.status}; ${files.length} batch(es) queued`);
      const result = await response.json() as BatchSummary & Partial<BatchAcquisition & { batchId: string }>;
      if (!Array.isArray(result.errors) || result.errors.length > 0 ||
          (batch.batchId !== undefined && (result.batchId !== batch.batchId || result.runId !== batch.runId ||
            result.acquiredAt !== batch.acquiredAt)) ||
          ![result.newSourceItems, result.updatedSourceItems, result.unchangedSourceItems]
            .every((n) => Number.isSafeInteger(n) && n >= 0) ||
          result.newSourceItems + result.updatedSourceItems + result.unchangedSourceItems !== batch.listings.length) {
        throw new Error(`${source} importer returned an invalid or incomplete response; batch retained`);
      }
      // Remove only after a complete, acknowledged canonical DB ingestion.
      onAcknowledged?.(file);
      fs.unlinkSync(filePath);
      combined.newSourceItems += result.newSourceItems;
      combined.updatedSourceItems += result.updatedSourceItems;
      combined.unchangedSourceItems += result.unchangedSourceItems;
      const onNew = newListingCallbacks.get(filePath);
      newListingCallbacks.delete(filePath);
      if (onNew && batch.listings.length === 1 && result.newSourceItems === 1) onNew(batch.listings[0]!);
    }
    return combined;
  } finally {
    releaseFlush();
    if (pendingFlushes.get(outboxDir) === currentFlush) pendingFlushes.delete(outboxDir);
  }
}

export async function queueFacebookBatch(
  target: Group, listings: RawListing[], outboxDir: string, url: string, token: string,
  transport: typeof fetch = fetch, onDurable?: () => void,
  timeoutMs = 30_000, source = 'Facebook', maxBatchItems = 10,
  onNew?: (listing: RawListing) => void,
  acquisition?: BatchAcquisition,
  onAcknowledged?: (file: string) => void,
): Promise<BatchSummary> {
  requireSecureTransport(url, token, source);
  outboxDir = path.resolve(outboxDir);
  if (!listings.length) {
    onDurable?.();
    return flushFacebookOutbox(outboxDir, url, token, transport, timeoutMs, source);
  }
  fs.mkdirSync(outboxDir, { recursive: true, mode: 0o700 });
  // Validate ALL items before creating any queue files. Keep each request below
  // Fastify's 1 MiB limit and the server's 10-listing count limit.
  const chunks: RawListing[][] = [];
  let chunk: RawListing[] = [];
  const payload = (items: RawListing[], batchId: string): Batch => ({
    target, listings: items, ...(acquisition ? { ...acquisition, batchId } : {}),
  });
  const size = (items: RawListing[]) => Buffer.byteLength(JSON.stringify(payload(items, '00000000-0000-4000-8000-000000000000')));
  for (const listing of listings) {
    if (size([listing]) > MAX_BATCH_BYTES) {
      throw new Error(`${source} listing exceeds remote ingest 1 MiB request limit`);
    }
    if (chunk.length >= (onNew ? 1 : maxBatchItems) || (chunk.length > 0 &&
        size([...chunk, listing]) > MAX_BATCH_BYTES)) {
      chunks.push(chunk);
      chunk = [];
    }
    chunk.push(listing);
  }
  if (chunk.length) chunks.push(chunk);
  const registered: string[] = [];
  try {
    for (const listingsChunk of chunks) {
      const batchId = crypto.randomUUID();
      const id = `${Date.now()}-${batchId}`;
      const tmpPath = path.join(outboxDir, `${id}.tmp`);
      const readyPath = path.join(outboxDir, `${id}.json`);
      // A complete, private on-disk outbox survives transient network outages.
      fs.writeFileSync(tmpPath, JSON.stringify(payload(listingsChunk, batchId)), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmpPath, readyPath);
      if (onNew) {
        newListingCallbacks.set(readyPath, onNew);
        registered.push(readyPath);
      }
    }
    // The producer may safely advance its seen-state once every new batch is
    // durable, even if the HTTP attempt fails and the outbox must retry later.
    onDurable?.();
    return await flushFacebookOutbox(outboxDir, url, token, transport, timeoutMs, source, onAcknowledged);
  } finally {
    for (const file of registered) newListingCallbacks.delete(file);
  }
}

/** Local mode stays compatible; VPS mode never writes Facebook rows to the Mac's SQLite. */
export async function submitFacebookListings(
  container: AppContainer | undefined, target: Group, listings: RawListing[], onDurable?: () => void,
  onNew?: (listing: RawListing) => void,
): Promise<BatchSummary> {
  if (!env.FB_INGEST_URL) {
    if (!container) throw new Error('Local Facebook ingestion needs a database container');
    const result = await ingestFacebookGroupListings(container, target, listings);
    if (!result.errors.length) onDurable?.();
    return result;
  }
  if (!env.FB_INGEST_TOKEN) throw new Error('FB_INGEST_URL is set but FB_INGEST_TOKEN is missing');
  return queueFacebookBatch(target, listings, OUTBOX_DIR, env.FB_INGEST_URL, env.FB_INGEST_TOKEN, fetch, onDurable,
    30_000, 'Facebook', 10, onNew);
}

export async function flushConfiguredFacebookOutbox(): Promise<BatchSummary> {
  if (!env.FB_INGEST_URL) return emptySummary();
  if (!env.FB_INGEST_TOKEN) throw new Error('FB_INGEST_URL is set but FB_INGEST_TOKEN is missing');
  return flushFacebookOutbox(OUTBOX_DIR, env.FB_INGEST_URL, env.FB_INGEST_TOKEN);
}
