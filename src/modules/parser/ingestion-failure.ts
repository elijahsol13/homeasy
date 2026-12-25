import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export type IngestionItemError = { externalId?: string; message: string };

export function summarizeIngestionErrors(errors: IngestionItemError[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const error of errors) {
    const message = typeof error.message === 'string' ? error.message : '';
    const category = /SQLITE_BUSY|database (?:is )?locked/i.test(message) ? 'locked'
      : /constraint failed|SQLITE_CONSTRAINT/i.test(message) ? 'constraint' : 'other';
    counts[category] = (counts[category] ?? 0) + 1;
  }
  return counts;
}

export class AtomicIngestionError extends Error {
  constructor(readonly errors: IngestionItemError[]) {
    super(`Atomic discovery DB stage rejected ${errors.length} failed item(s)`);
    this.name = 'AtomicIngestionError';
  }
}

export async function writeIngestionFailureEvidence(directory: string, runId: string, errors: IngestionItemError[]): Promise<string> {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(runId)) throw new Error('Invalid run ID');
  const target = path.join(directory, `${runId}_ingestion_errors.json`);
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify({ runId, errors }), { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, target);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  return target;
}
