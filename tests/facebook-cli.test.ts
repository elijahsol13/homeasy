import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('Facebook scraper CLI exit status', () => {
  const project = path.resolve(__dirname, '..');

  test.each([
    { sessionExists: false, expectedMessage: 'Facebook session not found' },
    { sessionExists: true, expectedMessage: 'Camoufox python env not found' },
  ])('returns failure when $expectedMessage', ({ sessionExists, expectedMessage }) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'homeasy-facebook-cli-'));
    try {
      if (sessionExists) {
        fs.mkdirSync(path.join(directory, 'data'));
        fs.writeFileSync(path.join(directory, 'data', 'fb_session.json'), '{}');
      }
      const result = spawnSync(process.execPath, [
        '-r', require.resolve('ts-node/register/transpile-only'),
        path.join(project, 'src/modules/parser/facebook.scraper.ts'), '--smoke',
      ], {
        cwd: directory,
        encoding: 'utf8',
        timeout: 20_000,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          NODE_ENV: 'test',
          BOT_TOKEN: '123456789:fixture-only-no-network',
          TS_NODE_PROJECT: path.join(project, 'tsconfig.json'),
          FB_INGEST_URL: 'https://example.invalid/ingest',
          FB_INGEST_TOKEN: 'fixture-token-012345678901234567890123456789',
          CAMOUFOX_PYTHON: path.join(directory, 'nonexistent-python'),
        },
      });
      expect(result.error).toBeUndefined();
      expect(result.stdout + result.stderr).toContain(expectedMessage);
      expect(result.status).toBe(1);
      expect(fs.existsSync(path.join(directory, 'data', 'fb_runtime.lock'))).toBe(false);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
