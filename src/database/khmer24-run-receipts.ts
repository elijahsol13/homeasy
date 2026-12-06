import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import type { IngestionBatchResult, SourceRunContext } from '../modules/parser/ingestion-contracts';
import { KHMER24_MAX_LISTINGS, KHMER24_RETENTION_MS, khmer24RunSummarySchema } from '../modules/parser/khmer24-run-summary';

export class Khmer24ReceiptConflict extends Error {}
type BatchIdentity = NonNullable<SourceRunContext['acquisition']>;
type BatchAck = Pick<IngestionBatchResult, 'newSourceItems' | 'updatedSourceItems' | 'unchangedSourceItems' | 'errors'> & BatchIdentity;
export class Khmer24BatchReplay extends Error {
  constructor(readonly ack: BatchAck) { super('Khmer24 batch already accepted'); }
}

function acceptedKhmer24Run(db: DatabaseSync, runId: string) {
  return db.prepare('SELECT COALESCE(SUM(item_count), 0) AS items, MIN(acquired_at) AS first, MAX(acquired_at) AS last FROM khmer24_batch_receipts WHERE run_id = ?')
    .get(runId) as { items: number; first: string | null; last: string | null };
}

export function pruneKhmer24Receipts(db: DatabaseSync, now: number): void {
  // Unfinished runs must retain their original batch ACKs, even if the Mac
  // cannot deliver the remaining chunks or final summary within 90 days.
  db.prepare(`DELETE FROM khmer24_batch_receipts WHERE run_id IN (
    SELECT b.run_id FROM khmer24_batch_receipts b JOIN khmer24_run_receipts r ON r.run_id = b.run_id
    WHERE json_extract(r.summary_json, '$.delivery') <> 'error'
    GROUP BY b.run_id HAVING MAX(b.received_at_ms) < ? AND MAX(r.received_at_ms) < ?
  )`).run(now - KHMER24_RETENTION_MS, now - KHMER24_RETENTION_MS);
  db.prepare(`DELETE FROM khmer24_run_receipts WHERE received_at_ms < ?
    AND json_extract(summary_json, '$.delivery') <> 'error'
    AND NOT EXISTS (SELECT 1 FROM khmer24_batch_receipts b WHERE b.run_id = khmer24_run_receipts.run_id)`)
    .run(now - KHMER24_RETENTION_MS);
  db.prepare(`DELETE FROM khmer24_run_receipt_history WHERE received_at_ms < ?
    OR NOT EXISTS (SELECT 1 FROM khmer24_run_receipts r WHERE r.run_id=khmer24_run_receipt_history.run_id)`)
    .run(now - KHMER24_RETENTION_MS);
}

function requireNewRunCapacity(db: DatabaseSync, acquiredAtMs: number, now: number): void {
  if (acquiredAtMs < now - KHMER24_RETENTION_MS) {
    throw new Khmer24ReceiptConflict('Expired unknown Khmer24 acquisition');
  }
  const { n } = db.prepare(`SELECT count(*) AS n FROM (
    SELECT run_id FROM khmer24_run_receipts UNION SELECT run_id FROM khmer24_batch_receipts
  )`).get() as { n: number };
  if (n >= 1024) throw new Error('Khmer24 receipt capacity reached');
}

export function initKhmer24RunReceipts(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS khmer24_run_receipts (
    run_id TEXT PRIMARY KEY, revision INTEGER NOT NULL,
    summary_json TEXT NOT NULL, received_at_ms INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS khmer24_run_receipts_received ON khmer24_run_receipts(received_at_ms);
  CREATE TABLE IF NOT EXISTS khmer24_run_receipt_history (
    run_id TEXT NOT NULL, revision INTEGER NOT NULL,
    summary_json TEXT NOT NULL, received_at_ms INTEGER NOT NULL,
    PRIMARY KEY (run_id, revision)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS khmer24_run_history_received ON khmer24_run_receipt_history(received_at_ms);
  CREATE TABLE IF NOT EXISTS khmer24_batch_receipts (
    batch_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, acquired_at TEXT NOT NULL,
    payload_hash TEXT NOT NULL, item_count INTEGER NOT NULL, ack_json TEXT NOT NULL, received_at_ms INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS khmer24_batch_receipts_run ON khmer24_batch_receipts(run_id);
  CREATE INDEX IF NOT EXISTS khmer24_batch_receipts_received ON khmer24_batch_receipts(received_at_ms);
  INSERT OR IGNORE INTO khmer24_run_receipt_history SELECT run_id,revision,summary_json,received_at_ms FROM khmer24_run_receipts`);
}

/** Both check and commit are repeated inside the synchronous ingestion transaction. */
export function prepareKhmer24BatchReceipt(db: DatabaseSync, identity: BatchIdentity, payload: unknown, itemCount: number) {
  const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  return {
    check() {
      const prior = db.prepare('SELECT payload_hash, ack_json FROM khmer24_batch_receipts WHERE batch_id = ?')
        .get(identity.batchId) as { payload_hash: string; ack_json: string } | undefined;
      if (prior) {
        if (prior.payload_hash !== hash) throw new Khmer24ReceiptConflict('Conflicting Khmer24 batch');
        throw new Khmer24BatchReplay(JSON.parse(prior.ack_json) as BatchAck);
      }
      const accepted = acceptedKhmer24Run(db, identity.runId);
      if ((accepted.items && (accepted.first !== identity.acquiredAt || accepted.last !== identity.acquiredAt)) ||
          accepted.items + itemCount > KHMER24_MAX_LISTINGS) {
        throw new Khmer24ReceiptConflict('Inconsistent Khmer24 acquisition');
      }
      const row = db.prepare('SELECT summary_json FROM khmer24_run_receipts WHERE run_id = ?')
        .get(identity.runId) as { summary_json: string } | undefined;
      if (row) {
        const summary = khmer24RunSummarySchema.parse(JSON.parse(row.summary_json));
        if (summary.collection !== 'success' || summary.delivery !== 'error' ||
            summary.finishedAtMs !== Date.parse(identity.acquiredAt) || accepted.items + itemCount > summary.collected) {
          throw new Khmer24ReceiptConflict('Batch conflicts with Khmer24 run summary');
        }
      } else if (!accepted.items) {
        const now = Date.now();
        pruneKhmer24Receipts(db, now);
        requireNewRunCapacity(db, Date.parse(identity.acquiredAt), now);
      }
    },
    commit(result: Pick<IngestionBatchResult, 'newSourceItems' | 'updatedSourceItems' | 'unchangedSourceItems' | 'errors'>) {
      const ack: BatchAck = { newSourceItems: result.newSourceItems, updatedSourceItems: result.updatedSourceItems,
        unchangedSourceItems: result.unchangedSourceItems, errors: result.errors, ...identity };
      if (ack.errors.length || ack.newSourceItems + ack.updatedSourceItems + ack.unchangedSourceItems !== itemCount) {
        throw new Error('Incomplete Khmer24 batch cannot be acknowledged');
      }
      const now = Date.now();
      db.prepare('INSERT INTO khmer24_batch_receipts VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(identity.batchId, identity.runId, identity.acquiredAt, hash, itemCount, JSON.stringify(ack), now);
      pruneKhmer24Receipts(db, now);
    },
  };
}

export function receiveKhmer24Run(db: DatabaseSync, input: unknown, now = Date.now()) {
  const summary = khmer24RunSummarySchema.parse(input);
  const json = JSON.stringify(summary);
  db.exec('BEGIN IMMEDIATE');
  try {
    pruneKhmer24Receipts(db, now);
    const accepted = acceptedKhmer24Run(db, summary.runId);
    const acquiredAt = new Date(summary.finishedAtMs).toISOString();
    if ((accepted.items && (accepted.first !== acquiredAt || accepted.last !== acquiredAt)) ||
        accepted.items > summary.collected || (summary.delivery === 'delivered' && accepted.items !== summary.collected)) {
      throw new Khmer24ReceiptConflict('Summary conflicts with accepted Khmer24 batches');
    }
    const prior = db.prepare('SELECT revision, summary_json FROM khmer24_run_receipts WHERE run_id = ?')
      .get(summary.runId) as { revision: number; summary_json: string } | undefined;
    if (prior && (prior.revision > summary.revision ||
        (prior.revision === summary.revision && prior.summary_json !== json))) {
      throw new Khmer24ReceiptConflict('Conflicting Khmer24 run summary');
    }
    if (prior && prior.revision < summary.revision) {
      const old = khmer24RunSummarySchema.parse(JSON.parse(prior.summary_json));
      if (JSON.stringify(old.windows) !== JSON.stringify(summary.windows) ||
          old.startedAtMs !== summary.startedAtMs || old.finishedAtMs !== summary.finishedAtMs ||
          old.collection !== summary.collection || old.collectionError !== summary.collectionError ||
          old.collected !== summary.collected || summary.deliveryFailures < old.deliveryFailures ||
          summary.summaryFailures < old.summaryFailures ||
          (old.delivery === 'delivered' && summary.delivery !== 'delivered')) {
        throw new Khmer24ReceiptConflict('Invalid Khmer24 run revision');
      }
    }
    if (!prior) {
      const day = summary.runId.slice(0, 10);
      const sameDay = db.prepare('SELECT summary_json FROM khmer24_run_receipts WHERE run_id BETWEEN ? AND ?')
        .all(day + 'T09:00', day + 'T18:00') as { summary_json: string }[];
      if (sameDay.some(row => khmer24RunSummarySchema.parse(JSON.parse(row.summary_json)).windows
        .some(window => summary.windows.includes(window)))) {
        throw new Khmer24ReceiptConflict('Khmer24 window already received');
      }
      if (!accepted.items) requireNewRunCapacity(db, summary.finishedAtMs, now);
      db.prepare('INSERT INTO khmer24_run_receipts VALUES (?, ?, ?, ?)').run(summary.runId, summary.revision, json, now);
    } else if (prior.revision < summary.revision) {
      db.prepare('UPDATE khmer24_run_receipts SET revision = ?, summary_json = ?, received_at_ms = ? WHERE run_id = ?')
        .run(summary.revision, json, now, summary.runId);
    }
    if (!prior || prior.revision < summary.revision) {
      db.prepare('INSERT INTO khmer24_run_receipt_history VALUES (?, ?, ?, ?)')
        .run(summary.runId, summary.revision, json, now);
    }
    db.exec('COMMIT');
    return { runId: summary.runId, revision: summary.revision, accepted: true as const };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
