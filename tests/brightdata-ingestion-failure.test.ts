import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AtomicIngestionError, summarizeIngestionErrors, writeIngestionFailureEvidence } from '../src/modules/parser/ingestion-failure';

test('preserves actionable ingestion errors in a private evidence file', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'homeasy-ingestion-error-'));
  try {
    const errors = [{ externalId: 'post-1', message: 'UNIQUE constraint failed: source_items.external_id' }];
    const error = new AtomicIngestionError(errors);
    expect(error.message).toMatch(/1 failed item/);
    const file = await writeIngestionFailureEvidence(dir, 'fixture_ai', error.errors);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({ runId: 'fixture_ai', errors });
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('reports categories without leaking source content or identifiers', () => {
  const result = summarizeIngestionErrors([
    { externalId: 'private-post', message: 'SQLITE_BUSY: database is locked' },
    { message: 'UNIQUE constraint failed: source_items.external_id' },
    { message: 'private source text' },
  ]);
  expect(result).toEqual({ locked: 1, constraint: 1, other: 1 });
  expect(JSON.stringify(result)).not.toMatch(/private/);
});

test('rejects unsafe run identifiers before writing evidence', async () => {
  await expect(writeIngestionFailureEvidence(os.tmpdir(), '../unsafe', [{ message: 'error' }])).rejects.toThrow(/run/i);
});
