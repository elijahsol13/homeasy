import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveAuthenticatedK24Session } from '../src/modules/parser/k24-login';

describe('Khmer24 attended session persistence', () => {
  let dir: string;
  let destination: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homeasy-k24-login-'));
    destination = path.join(dir, 'session.json');
    fs.writeFileSync(destination, 'previous', { mode: 0o600 });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  test('preserves previous session if authentication was not verified', () => {
    expect(() => saveAuthenticatedK24Session(destination, false, { cookies: [], origins: [] })).toThrow(/authentication/i);
    expect(fs.readFileSync(destination, 'utf8')).toBe('previous');
  });
  test('persists only Khmer24 storage with private permissions', () => {
    const cookie = { name: 'session', value: 'test', domain: '.khmer24.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' as const };
    saveAuthenticatedK24Session(destination, true, { cookies: [cookie, { ...cookie, domain: '.google.com' }], origins: [{ origin: 'https://www.khmer24.com', localStorage: [] }, { origin: 'https://accounts.google.com', localStorage: [] }] });
    expect(JSON.parse(fs.readFileSync(destination, 'utf8'))).toEqual({ cookies: [cookie], origins: [{ origin: 'https://www.khmer24.com', localStorage: [] }] });
    expect(fs.statSync(destination).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(destination + '.previous', 'utf8')).toBe('previous');
    expect(fs.statSync(destination + '.previous').mode & 0o777).toBe(0o600);
  });
});
