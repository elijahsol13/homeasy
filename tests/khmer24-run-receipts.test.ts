import Fastify from 'fastify';
import { DatabaseSync } from 'node:sqlite';
import type { AppContainer } from '../src/container';
import { env } from '../src/config/env';
import { khmer24IngestRoutes } from '../src/modules/api/routes/khmer24-ingest.routes';
import { receiveKhmer24Run, initKhmer24RunReceipts, pruneKhmer24Receipts, prepareKhmer24BatchReceipt } from '../src/database/khmer24-run-receipts';
import { KHMER24_RETENTION_MS, KHMER24_RUN_SUMMARY_PATH } from '../src/modules/parser/khmer24-run-summary';

const summary = {
  runId: '2026-12-04T09:00', windows: ['2026-12-04T09:00'], revision: 1,
  startedAtMs: Date.parse('2026-12-04T09:01:00+07:00'), finishedAtMs: Date.parse('2026-12-04T09:02:00+07:00'),
  collection: 'success', collectionError: null, collected: 1, delivery: 'error', deliveryFailures: 1, summaryFailures: 0,
};

it('validates authorization, schema, complete ACK, replay and conflicting revisions through Fastify', async () => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  const initial = env.K24_INGEST_TOKEN;
  const token = 'k'.repeat(40);
  env.K24_INGEST_TOKEN = token;
  try {
    await app.register(khmer24IngestRoutes, { container: { db } as AppContainer });
    const request = { method: 'POST' as const, url: KHMER24_RUN_SUMMARY_PATH, payload: summary };
    expect((await app.inject(request)).statusCode).toBe(401);
    const headers = { authorization: 'Bearer ' + token };
    expect((await app.inject({ ...request, headers, payload: { ...summary, collected: 501 } })).statusCode).toBe(400);
    expect((await app.inject({ ...request, headers, payload: { ...summary, windows: ['2026-12-04T13:00'] } })).statusCode).toBe(400);
    for (let i = 0; i < 2; i++) {
      const result = await app.inject({ ...request, headers });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toEqual({ runId: summary.runId, revision: 1, accepted: true });
    }
    const next = { ...summary, revision: 2, delivery: 'delivered' };
    expect((await app.inject({ ...request, headers, payload: next })).statusCode).toBe(409);
    db.prepare('INSERT INTO khmer24_batch_receipts VALUES (?,?,?,?,?,?,?)').run('batch-fixture', summary.runId,
      new Date(summary.finishedAtMs).toISOString(), 'fixture', 1, '{}', Date.now());
    expect((await app.inject({ ...request, headers, payload: next })).statusCode).toBe(200);
    expect((await app.inject({ ...request, headers })).statusCode).toBe(409);
    expect((await app.inject({ ...request, headers, payload: { ...next, collected: 2 } })).statusCode).toBe(409);
    expect(db.prepare('SELECT count(*) AS n FROM khmer24_run_receipts').get()).toEqual({ n: 1 });
  } finally {
    env.K24_INGEST_TOKEN = initial;
    await app.close();
    db.close();
  }
});

it('expires old receipts on new ingestion and preserves the latest revision', () => {
  const db = new DatabaseSync(':memory:');
  try {
    initKhmer24RunReceipts(db);
    receiveKhmer24Run(db, { ...summary, collected: 0, delivery: 'not_required', deliveryFailures: 0 }, 1000);
    const next = { ...summary, runId: '2026-12-05T09:00', windows: ['2026-12-05T09:00'], startedAtMs: summary.startedAtMs + 86400_000, finishedAtMs: summary.finishedAtMs + 86400_000 };
    receiveKhmer24Run(db, next, KHMER24_RETENTION_MS + 1001);
    expect(db.prepare('SELECT run_id FROM khmer24_run_receipts').all()).toEqual([{ run_id: next.runId }]);
  } finally { db.close(); }
});

it('retains all receipts of incomplete runs and expires complete cohorts together', () => {
  const db = new DatabaseSync(':memory:');
  try {
    initKhmer24RunReceipts(db);
    const old = 1000;
    const later = old + KHMER24_RETENTION_MS + 1;
    receiveKhmer24Run(db, { ...summary, collected: 2 }, old);
    const insert = db.prepare('INSERT INTO khmer24_batch_receipts VALUES (?,?,?,?,?,?,?)');
    const acquiredAt = new Date(summary.finishedAtMs).toISOString();
    insert.run('first', summary.runId, acquiredAt, 'fixture', 1, '{}', old);
    pruneKhmer24Receipts(db, later);
    expect(db.prepare('SELECT count(*) AS n FROM khmer24_batch_receipts').get()).toEqual({ n: 1 });
    insert.run('second', summary.runId, acquiredAt, 'fixture', 1, '{}', later);
    receiveKhmer24Run(db, { ...summary, collected: 2, revision: 2, delivery: 'delivered' }, later);
    expect(db.prepare('SELECT count(*) AS n FROM khmer24_batch_receipts').get()).toEqual({ n: 2 });
    pruneKhmer24Receipts(db, later + KHMER24_RETENTION_MS + 1);
    expect(db.prepare('SELECT count(*) AS n FROM khmer24_batch_receipts').get()).toEqual({ n: 0 });
  } finally { db.close(); }
});

it('does not accept an expired completed acquisition as a new run', () => {
  const db = new DatabaseSync(':memory:');
  const acquiredAt = new Date(summary.finishedAtMs).toISOString();
  const late = summary.finishedAtMs + KHMER24_RETENTION_MS + 1;
  const clock = jest.spyOn(Date, 'now').mockReturnValue(late);
  try {
    initKhmer24RunReceipts(db);
    const identity = { runId: summary.runId, batchId: 'fixture', acquiredAt };
    expect(() => prepareKhmer24BatchReceipt(db, identity, {}, 1).check()).toThrow('Expired unknown');
    expect(() => receiveKhmer24Run(db, summary, late)).toThrow('Expired unknown');
  } finally { clock.mockRestore(); db.close(); }
});

it('rejects a second run claiming a previously received window', () => {
  const db = new DatabaseSync(':memory:');
  try {
    initKhmer24RunReceipts(db);
    receiveKhmer24Run(db, summary);
    const overlapping = { ...summary, runId: '2026-12-04T13:00',
      windows: [summary.runId, '2026-12-04T13:00'],
      startedAtMs: summary.startedAtMs + 4 * 3600_000, finishedAtMs: summary.finishedAtMs + 4 * 3600_000 };
    expect(() => receiveKhmer24Run(db, overlapping)).toThrow('window');
  } finally { db.close(); }
});
