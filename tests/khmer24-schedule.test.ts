import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runKhmer24Tick, dueKhmer24Windows } from '../src/modules/parser/khmer24-schedule';
import { receiveKhmer24Run, initKhmer24RunReceipts, prepareKhmer24BatchReceipt, Khmer24BatchReplay } from '../src/database/khmer24-run-receipts';
import type { RawListing } from '../src/modules/parser/schemas';

const at = (time: string) => new Date(`2026-12-04T${time}:00+07:00`);
const listing: RawListing = { source_url: 'https://www.khmer24.com/en/test-adid-12345', raw_text: 'fixture', photos: [] };
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k24-schedule-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function fixture() {
  const db = new DatabaseSync(':memory:');
  initKhmer24RunReceipts(db);
  const collect = jest.fn(async () => [listing]);
  const transport = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(init?.redirect).toBe('error');
    const body = JSON.parse(String(init?.body));
    if (String(url).endsWith('/run-summary')) return Response.json(receiveKhmer24Run(db, body));
    const result = { newSourceItems: body.listings.length, updatedSourceItems: 0, unchangedSourceItems: 0, errors: [] };
    const identity = { runId: body.runId, batchId: body.batchId, acquiredAt: body.acquiredAt };
    const receipt = prepareKhmer24BatchReceipt(db, identity, body, body.listings.length);
    try { receipt.check(); }
    catch (error) { if (error instanceof Khmer24BatchReplay) return Response.json(error.ack); throw error; }
    receipt.commit(result);
    return Response.json({ ...result, ...identity });
  }) as jest.MockedFunction<typeof fetch>;
  return { db, collect, transport, directory: dir, url: 'https://example.test/api/v1/internal/khmer24/ingest', token: 'k'.repeat(40) };
}

it('uses Cambodian daytime slots, even on a host in another timezone', () => {
  expect(dueKhmer24Windows(at('08:59'))).toEqual([]);
  expect(dueKhmer24Windows(at('13:01'))).toEqual(['2026-12-04T09:00', '2026-12-04T13:00']);
  expect(dueKhmer24Windows(at('18:01'))).toHaveLength(3);
  expect(dueKhmer24Windows(at('23:00'))).toEqual([]);
});

it('coalesces missed windows and persists empty success across restart', async () => {
  const f = fixture();
  f.collect.mockResolvedValue([]);
  await runKhmer24Tick({ ...f, now: at('13:01') });
  await runKhmer24Tick({ ...f, now: at('13:02') });
  expect(f.collect).toHaveBeenCalledTimes(1);
  const row = f.db.prepare('SELECT summary_json FROM khmer24_run_receipts').get() as { summary_json: string };
  expect(JSON.parse(row.summary_json)).toMatchObject({ collection: 'success', collected: 0, delivery: 'not_required', windows: ['2026-12-04T09:00', '2026-12-04T13:00'] });
  f.db.close();
});

it('does not overlap and distinguishes collection errors', async () => {
  const f = fixture();
  let reject!: (e: Error) => void;
  f.collect.mockImplementation(() => new Promise((_resolve, r) => { reject = r; }));
  const first = runKhmer24Tick({ ...f, now: at('09:00') });
  await runKhmer24Tick({ ...f, now: at('09:01') });
  reject(new Error('fixture collection failed'));
  await first;
  expect(f.collect).toHaveBeenCalledTimes(1);
  const row = f.db.prepare('SELECT summary_json FROM khmer24_run_receipts').get() as { summary_json: string };
  expect(JSON.parse(row.summary_json)).toMatchObject({ collection: 'error', delivery: 'not_required', collected: 0 });
  f.db.close();
});

it('aborts an in-flight delivery on shutdown and retries the same durable batch', async () => {
  const f = fixture();
  const original = f.transport.getMockImplementation()!;
  const controller = new AbortController();
  let firstBatch: string | undefined;
  let signalAborted = false;
  f.transport.mockImplementation(async (url, init) => {
    if (!String(url).endsWith('/ingest')) return original(url, init);
    firstBatch = String(init?.body);
    controller.abort();
    signalAborted = init?.signal?.aborted === true;
    throw new Error('interrupted transport');
  });
  await runKhmer24Tick({ ...f, now: at('09:00'), signal: controller.signal });
  expect(signalAborted).toBe(true);
  expect(f.transport).toHaveBeenCalledTimes(1);
  f.transport.mockImplementation(original);
  await runKhmer24Tick({ ...f, now: at('09:05') });
  expect(f.collect).toHaveBeenCalledTimes(1);
  expect(String(f.transport.mock.calls[1]?.[1]?.body)).toBe(firstBatch);
  const row = f.db.prepare('SELECT summary_json FROM khmer24_run_receipts').get() as { summary_json: string };
  expect(JSON.parse(row.summary_json)).toMatchObject({ delivery: 'delivered', collected: 1 });
  f.db.close();
});

it('uses a single delivery deadline across batches and resumes the remainder', async () => {
  const f = fixture();
  const deadline = new AbortController();
  const timeout = jest.spyOn(AbortSignal, 'timeout').mockImplementationOnce(() => deadline.signal);
  try {
    f.collect.mockResolvedValue(Array.from({ length: 6 }, (_, i) => ({ ...listing, source_url: listing.source_url! + i })));
    const original = f.transport.getMockImplementation()!;
    f.transport.mockImplementation(async (url, init) => {
      const response = await original(url, init);
      if (String(url).endsWith('/ingest')) deadline.abort();
      return response;
    });
    await runKhmer24Tick({ ...f, now: at('09:00') });
    const batches = () => f.transport.mock.calls.filter(([url]) => String(url).endsWith('/ingest'));
    expect(batches()).toHaveLength(1);
    const outbox = path.join(dir, 'outbox', '2026-12-04T09:00');
    const pending = fs.readdirSync(outbox).filter(file => file.endsWith('.json'));
    expect(pending).toHaveLength(1);
    const saved = JSON.parse(fs.readFileSync(path.join(outbox, pending[0]!), 'utf8'));
    f.transport.mockImplementation(original);
    await runKhmer24Tick({ ...f, now: at('09:05') });
    expect(batches()).toHaveLength(2);
    expect(JSON.parse(String(batches()[1]?.[1]?.body))).toEqual(saved);
    expect(f.collect).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(outbox)).toBe(false);
  } finally {
    timeout.mockRestore();
    f.db.close();
  }
});

it('retries durable failed data at 5/10/15 minutes then recovers without collecting again', async () => {
  const f = fixture();
  const original = f.transport.getMockImplementation()!;
  let failed = true;
  f.transport.mockImplementation(async (url, init) => String(url).endsWith('/ingest') && failed ? new Response('', { status: 503 }) : original(url, init));
  for (const time of ['09:00', '09:04', '09:05', '09:14', '09:15', '09:29']) await runKhmer24Tick({ ...f, now: at(time) });
  expect(f.transport.mock.calls.filter(([url]) => String(url).endsWith('/ingest'))).toHaveLength(3);
  failed = false;
  await runKhmer24Tick({ ...f, now: at('09:30') });
  expect(f.collect).toHaveBeenCalledTimes(1);
  const row = f.db.prepare('SELECT summary_json FROM khmer24_run_receipts').get() as { summary_json: string };
  expect(JSON.parse(row.summary_json)).toMatchObject({ collection: 'success', delivery: 'delivered', collected: 1, deliveryFailures: 3 });
  f.db.close();
});

it('keeps the acknowledged batch separate from an unacknowledged summary across restart', async () => {
  const f = fixture();
  const original = f.transport.getMockImplementation()!;
  let drop = true;
  f.transport.mockImplementation(async (url, init) => {
    const response = await original(url, init);
    if (String(url).endsWith('/run-summary') && drop) return Response.json({ accepted: true, runId: 'incorrect', revision: 1 });
    return response;
  });
  await runKhmer24Tick({ ...f, now: at('09:00') });
  drop = false;
  await runKhmer24Tick({ ...f, now: at('09:05') });
  expect(f.collect).toHaveBeenCalledTimes(1);
  expect(f.transport.mock.calls.filter(([url]) => String(url).endsWith('/ingest'))).toHaveLength(1);
  const row = f.db.prepare('SELECT summary_json FROM khmer24_run_receipts').get() as { summary_json: string };
  expect(JSON.parse(row.summary_json)).toMatchObject({ delivery: 'delivered', summaryFailures: 1, revision: 2 });
  f.db.close();
});

it('recovers an interrupted persisted collection without replaying its claimed slot', async () => {
  const f = fixture();
  const state = new DatabaseSync(path.join(dir, 'schedule.sqlite'));
  state.exec('CREATE TABLE runs (id TEXT PRIMARY KEY, state TEXT NOT NULL)');
  const runId = '2026-12-04T09:00';
  state.prepare('INSERT INTO runs VALUES (?, ?)').run(runId, JSON.stringify({
    summary: { runId, windows: [runId], revision: 0, startedAtMs: at('09:00').getTime(), finishedAtMs: at('09:00').getTime(), collection: 'error',
      collectionError: 'collector_failed', collected: 0, delivery: 'not_required', deliveryFailures: 0, summaryFailures: 0 },
    phase: 'collecting', nextAttempt: at('09:00').getTime(), consecutiveFailures: 0,
  }));
  state.close();
  await runKhmer24Tick({ ...f, now: at('09:10') });
  expect(f.collect).not.toHaveBeenCalled();
  const row = f.db.prepare('SELECT summary_json FROM khmer24_run_receipts').get() as { summary_json: string };
  expect(JSON.parse(row.summary_json)).toMatchObject({ collection: 'error', collectionError: 'interrupted' });
  f.db.close();
});

it('retains the failed batch after partial delivery and rejects oversized and redirected ACKs', async () => {
  const f = fixture();
  f.collect.mockResolvedValue(Array.from({ length: 6 }, (_, i) => ({ ...listing, source_url: listing.source_url! + i })));
  const original = f.transport.getMockImplementation()!;
  let attempts = 0;
  f.transport.mockImplementation(async (url, init) => {
    if (String(url).endsWith('/ingest')) {
      attempts++;
      if (attempts === 2) return new Response('x'.repeat(8193));
      if (attempts === 3) return new Response(null, { status: 302 });
    }
    return original(url, init);
  });
  await runKhmer24Tick({ ...f, now: at('09:00') });
  const outbox = path.join(dir, 'outbox', '2026-12-04T09:00');
  expect(fs.readdirSync(outbox).filter(file => file.endsWith('.json'))).toHaveLength(1);
  await runKhmer24Tick({ ...f, now: at('09:05') });
  expect(fs.readdirSync(outbox).filter(file => file.endsWith('.json'))).toHaveLength(1);
  await runKhmer24Tick({ ...f, now: at('09:15') });
  expect(fs.existsSync(outbox)).toBe(false);
  expect(attempts).toBe(4);
  f.db.close();
});

it('preserves acquisition and per-chunk batch identities across partial delivery and restart', async () => {
  const f = fixture();
  try {
    f.collect.mockResolvedValue(Array.from({ length: 6 }, (_, i) => ({ ...listing, source_url: listing.source_url! + i })));
    const original = f.transport.getMockImplementation()!;
    const sent: Array<{ runId: string; batchId: string; acquiredAt: string }> = [];
    f.transport.mockImplementation(async (url, init) => {
      if (String(url).endsWith('/ingest')) {
        sent.push(JSON.parse(String(init?.body)));
        if (sent.length === 2) {
          const response = await original(url, init);
          return Response.json({ ...await response.json(), batchId: 'incorrect' });
        }
      }
      return original(url, init);
    });
    await runKhmer24Tick({ ...f, now: at('13:01') });
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ runId: '2026-12-04T13:00', acquiredAt: at('13:01').toISOString(), batchId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(sent[1]).toMatchObject({ runId: sent[0].runId, acquiredAt: sent[0].acquiredAt, batchId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(sent[0].batchId).not.toBe(sent[1].batchId);
    await runKhmer24Tick({ ...f, now: at('13:06') });
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual(sent[1]);
    expect(f.collect).toHaveBeenCalledTimes(1);
  } finally { f.db.close(); }
});

it('recovers a missing pending outbox file with its original payload and identity', async () => {
  const f = fixture();
  try {
    const original = f.transport.getMockImplementation()!;
    let fail = true;
    const sent: string[] = [];
    f.transport.mockImplementation(async (url, init) => {
      if (String(url).endsWith('/ingest')) {
        sent.push(String(init?.body));
        if (fail) return new Response(null, { status: 503 });
      }
      return original(url, init);
    });
    await runKhmer24Tick({ ...f, now: at('09:00') });
    fs.rmSync(path.join(dir, 'outbox', '2026-12-04T09:00'), { recursive: true, force: true });
    fail = false;
    await runKhmer24Tick({ ...f, now: at('09:05') });
    expect(sent).toEqual([sent[0], sent[0]]);
    expect(f.collect).toHaveBeenCalledTimes(1);
    expect(f.db.prepare('SELECT count(*) AS n FROM khmer24_batch_receipts').get()).toEqual({ n: 1 });
    const row = f.db.prepare('SELECT summary_json FROM khmer24_run_receipts').get() as { summary_json: string };
    expect(JSON.parse(row.summary_json)).toMatchObject({ delivery: 'delivered', collected: 1 });
  } finally { f.db.close(); }
});

it('rejects collections that fail the server batch schema before staging or delivery', async () => {
  const f = fixture();
  try {
    f.collect.mockResolvedValue([{ ...listing, raw_text: 'x'.repeat(64_001) }]);
    await runKhmer24Tick({ ...f, now: at('09:00') });
    expect(f.transport.mock.calls.filter(([url]) => String(url).endsWith('/ingest'))).toHaveLength(0);
    const row = f.db.prepare('SELECT summary_json FROM khmer24_run_receipts').get() as { summary_json: string };
    expect(JSON.parse(row.summary_json)).toMatchObject({ collection: 'error', collectionError: 'invalid_result', collected: 0 });
  } finally { f.db.close(); }
});

it('backs off to hourly recovery after the three retries, including overnight delivery', async () => {
  const f = fixture();
  const original = f.transport.getMockImplementation()!;
  f.transport.mockImplementation(async (url, init) => String(url).endsWith('/ingest') ?
    new Response(null, { status: 503 }) : original(url, init));
  for (const time of ['18:00', '18:05', '18:15', '18:30', '19:29']) await runKhmer24Tick({ ...f, now: at(time) });
  expect(f.transport.mock.calls.filter(([url]) => String(url).endsWith('/ingest'))).toHaveLength(4);
  f.transport.mockImplementation(original);
  await runKhmer24Tick({ ...f, now: at('23:00') });
  expect(f.transport.mock.calls.filter(([url]) => String(url).endsWith('/ingest'))).toHaveLength(5);
  expect(f.collect).toHaveBeenCalledTimes(1);
  f.db.close();
});

it('prunes completed local state after 90 days and reports a new day independently', async () => {
  const f = fixture();
  f.collect.mockResolvedValue([]);
  await runKhmer24Tick({ ...f, now: at('18:00') });
  const later = new Date(at('09:00').getTime() + 91 * 86400_000);
  await runKhmer24Tick({ ...f, now: later });
  const state = new DatabaseSync(path.join(dir, 'schedule.sqlite'), { readOnly: true });
  try {
    const rows = state.prepare('SELECT id FROM runs').all() as { id: string }[];
    expect(rows).toEqual([{ id: dueKhmer24Windows(later)[0] }]);
    expect(f.collect).toHaveBeenCalledTimes(2);
  } finally {
    state.close();
    f.db.close();
  }
});
