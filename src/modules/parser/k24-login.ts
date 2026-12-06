/** Attended Khmer24 login with atomic, site-scoped session persistence. */
import path from 'node:path';
import fs from 'node:fs';
import type { BrowserContext } from 'playwright';
import { launchKhmer24Camoufox } from './khmer24-browser';
import { attachTrafficGuard } from './traffic-guard';

export const K24_SESSION_PATH = path.join(process.cwd(), 'data', 'k24_session.json');
export const K24_DEVICE_PATH = path.join(process.cwd(), 'data', 'k24_device.json');

type SessionState = Awaited<ReturnType<BrowserContext['storageState']>>;

function isKhmer24Domain(domain: string): boolean {
  return domain === 'khmer24.com' || domain.endsWith('.khmer24.com');
}

export function saveAuthenticatedK24Session(destination: string, authenticated: boolean, state: SessionState): void {
  if (!authenticated) throw new Error('Khmer24 authentication was not verified');
  const scopedState = {
    cookies: state.cookies.filter(cookie => isKhmer24Domain(cookie.domain)),
    origins: state.origins.filter(origin => {
      const url = new URL(origin.origin);
      return url.protocol === 'https:' && isKhmer24Domain(url.hostname);
    }),
  };
  if (!scopedState.cookies.length && !scopedState.origins.some(origin => origin.localStorage.length)) {
    throw new Error('No Khmer24 session storage available');
  }
  const directory = path.dirname(destination);
  const staging = fs.mkdtempSync(path.join(directory, '.k24-session-'));
  try {
    const next = path.join(staging, 'next.json');
    fs.writeFileSync(next, JSON.stringify(scopedState), { mode: 0o600, flag: 'wx' });
    if (fs.existsSync(destination)) {
      const previous = path.join(staging, 'previous.json');
      fs.writeFileSync(previous, fs.readFileSync(destination), { mode: 0o600, flag: 'wx' });
      fs.renameSync(previous, destination + '.previous');
    }
    fs.renameSync(next, destination);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export async function runK24Login(): Promise<void> {
  fs.mkdirSync(path.dirname(K24_SESSION_PATH), { recursive: true });
  if (fs.existsSync(K24_SESSION_PATH)) fs.chmodSync(K24_SESSION_PATH, 0o600);
  const camoufox = await launchKhmer24Camoufox({ headless: false, devicePath: K24_DEVICE_PATH });
  let context: BrowserContext | undefined;
  try {
    context = await camoufox.browser.newContext(
      fs.existsSync(K24_SESSION_PATH) ? { storageState: K24_SESSION_PATH } : undefined,
    );
    const page = await context.newPage();
    await attachTrafficGuard(page, { allowStylesheets: true });
    const navigation = await page.goto('https://www.khmer24.com/en/login', {
      waitUntil: 'domcontentloaded',
      timeout: 30_000,
    });
    if (!navigation || navigation.status() >= 400) {
      throw new Error(`Khmer24 login HTTP ${navigation?.status() ?? 'unknown'}`);
    }
    console.log('Log in manually in the Khmer24 browser window. The session is saved after the account menu appears (5 minute limit).');
    await page.waitForFunction(() => {
      if (!['www.khmer24.com', 'khmer24.com'].includes(location.hostname) || /\/login(?:\/|$)/.test(location.pathname)) return false;
      const avatar = document.querySelector('header [role="button"] img[alt]');
      return Boolean(avatar?.getAttribute('alt')?.trim());
    }, undefined, { timeout: 300_000 });
    saveAuthenticatedK24Session(K24_SESSION_PATH, true, await context.storageState());
    console.log('Verified Khmer24 account menu and saved site session securely.');
  } finally {
    await context?.close().catch(() => {});
    await camoufox.close().catch(() => {});
  }
}

if (require.main === module) {
  runK24Login().catch((err: unknown) => {
    console.error('Khmer24 login failed:', err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
