/**
 * Camoufox browser launcher for the TypeScript pipeline.
 *
 * Architecture: `scripts/camoufox/serve.py` spawns Camoufox as a Playwright
 * websocket server (pythonlib owns launch-time fingerprint options). We connect
 * with the project's own playwright (`firefox.connect`) — both sides run
 * Playwright 1.62, so the wire protocol matches.
 *
 * Hard-won constraints (see AGENTS.md):
 *  - Persistent contexts cannot be served over the websocket — use
 *    `browser.newContext({ storageState })` instead of launchPersistentContext.
 *  - The device identity (fingerprint preset + canvas/audio/font noise seeds)
 *    is pinned server-side in data/fb_device.json by serve.py. Do NOT pass
 *    userAgent/viewport/locale overrides on the client context — overriding
 *    desyncs the spoofed fingerprint.
 *  - Never automate Facebook credential entry; login is a human in a headed
 *    browser window (npm run fb:login).
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { firefox, type Browser } from 'playwright';

const CAMOUFOX_PYTHON =
  process.env.CAMOUFOX_PYTHON ?? path.join(process.cwd(), '.venv-camoufox', 'bin', 'python');
const SERVE_SCRIPT = path.join(process.cwd(), 'scripts', 'camoufox', 'serve.py');
const CONNECT_TIMEOUT_MS = 120_000;
const BROWSER_CLOSE_TIMEOUT_MS = 5_000;

function hasExited(proc: ChildProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

function waitForExit(proc: ChildProcess, timeout: number): Promise<boolean> {
  if (hasExited(proc)) return Promise.resolve(true);
  return new Promise(resolve => {
    const finish = (exited: boolean) => {
      clearTimeout(timer);
      proc.off('exit', onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeout);
    proc.once('exit', onExit);
  });
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try { return process.kill(-pid, signal); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

async function waitForGroup(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (signalGroup(pid, 0)) {
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return true;
}

/** Playwright launches Firefox in its own group. Remember only descendants
 * of this child, including their start times, so a reused PID is not enough
 * to authorize a signal after the Python parent exits. */
function trackMacProcessTree(proc: ChildProcess): () => number[] {
  const identities = new Map<number, string>();
  const ownedGroups = new Set<number>();
  return () => {
    if (!proc.pid) return [];
    const snapshot = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,lstart='], {
      encoding: 'utf8', timeout: 1_000, maxBuffer: 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C' },
    });
    const rows = snapshot.split('\n').flatMap(line => {
      const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
      return match ? [{ pid: Number(match[1]), parent: Number(match[2]), group: Number(match[3]), start: match[4] }] : [];
    });
    const owned = new Set(rows.filter(row => identities.get(row.pid) === row.start).map(row => row.pid));
    if (!hasExited(proc)) owned.add(proc.pid);
    let previousSize: number;
    do {
      previousSize = owned.size;
      for (const row of rows) if (owned.has(row.parent)) owned.add(row.pid);
    } while (owned.size !== previousSize);
    const members = rows.filter(row => owned.has(row.pid));
    for (const row of members) {
      identities.set(row.pid, row.start);
      if (row.pid === row.group) ownedGroups.add(row.group);
    }
    return [...new Set(members.filter(row => ownedGroups.has(row.group)).map(row => row.group))];
  };
}

function rememberProcessTree(tree?: () => number[]): void {
  try { tree?.(); }
  catch { /* Try again during teardown; never guess the ownership of a PID. */ }
}

async function stopServer(proc: ChildProcess, tree?: () => number[]): Promise<void> {
  if (tree && proc.pid) {
    rememberProcessTree(tree);
    if (!hasExited(proc)) {
      proc.kill('SIGINT');
      await waitForExit(proc, 22_000);
    }
    let groups: number[];
    try { groups = tree(); }
    catch {
      // Fall back to the child handle, never an unverified process group.
      if (!hasExited(proc)) {
        proc.kill('SIGTERM');
        if (!(await waitForExit(proc, 1_000))) {
          proc.kill('SIGKILL');
          await waitForExit(proc, 2_000);
        }
      }
      throw new Error('Camoufox process tree could not be verified');
    }
    const terminated = groups.filter(pid => signalGroup(pid, 'SIGTERM'));
    const exited = await Promise.all(terminated.map(pid => waitForGroup(pid, 1_000)));
    if (exited.every(Boolean) && hasExited(proc)) return;
    // Revalidate membership before escalating, including any newly seen groups.
    groups = tree();
    if (terminated.some((pid, i) => !exited[i] && !groups.includes(pid) && signalGroup(pid, 0))) {
      throw new Error('Camoufox surviving process group ownership could not be verified');
    }
    const killed = groups.filter(pid => signalGroup(pid, 'SIGKILL'));
    const stopped = await Promise.all(killed.map(pid => waitForGroup(pid, 2_000)));
    if (!stopped.every(Boolean) || !hasExited(proc)) throw new Error('Camoufox process group did not exit');
    return;
  }
  if (hasExited(proc) || !proc.pid) return;
  // The updated Python server handles KeyboardInterrupt by closing the driver
  // stdin and waiting for BrowserServer cleanup (15s + 5s fallbacks).
  proc.kill('SIGINT');
  if (await waitForExit(proc, 22_000)) return;
  proc.kill('SIGTERM');
  if (await waitForExit(proc, 1_000)) return;
  proc.kill('SIGKILL');
  if (!(await waitForExit(proc, 2_000))) throw new Error('Camoufox server did not exit');
}

async function closeBrowser(browser: Browser): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      browser.close(),
      new Promise<void>(resolve => { timer = setTimeout(resolve, BROWSER_CLOSE_TIMEOUT_MS); }),
    ]);
  } catch {
    // The server teardown below is also required for disconnected browsers.
  } finally {
    clearTimeout(timer);
  }
}

export interface CamoufoxBrowser {
  browser: Browser;
  /** Closes the browser and stops the python server process. */
  close: () => Promise<void>;
}

export interface LaunchCamoufoxOptions {
  headless?: boolean;
  pythonPath?: string;
  /** Device identity file (pinned fingerprint + seeds). Default data/fb_device.json. */
  devicePath?: string;
  signal?: AbortSignal;
  /** Opt in for the scheduled Mac collector, whose process tree we own. */
  manageProcessTree?: boolean;
}

export async function launchCamoufox(options: LaunchCamoufoxOptions = {}): Promise<CamoufoxBrowser> {
  const signal = options.signal;
  const cancelled = () => new Error('Camoufox launch cancelled');
  if (signal?.aborted) throw cancelled();
  const pythonPath = options.pythonPath ?? CAMOUFOX_PYTHON;
  if (!fs.existsSync(pythonPath)) {
    throw new Error(
      `Camoufox python env not found at ${pythonPath}.\n` +
        'Setup: python3 -m venv .venv-camoufox && ' +
        '.venv-camoufox/bin/pip install -r scripts/camoufox/requirements.txt && ' +
        '.venv-camoufox/bin/camoufox fetch',
    );
  }

  const args = [SERVE_SCRIPT];
  if (options.headless) args.push('--headless');
  if (options.devicePath) args.push('--device', options.devicePath);

  const detached = options.manageProcessTree === true && os.platform() === 'darwin';
  const proc: ChildProcess = spawn(pythonPath, args, {
    stdio: ['ignore', 'pipe', 'inherit'],
    detached,
  });
  const tree = detached ? trackMacProcessTree(proc) : undefined;
  rememberProcessTree(tree);

  // Keep draining stdout after startup, but never retain or print the endpoint.
  proc.on('error', () => {});
  try {
    const wsEndpoint = await new Promise<string>((resolve, reject) => {
      let buf = '';
      const cleanup = () => {
        clearTimeout(timer);
        proc.stdout!.off('data', onData);
        proc.stdout!.resume();
        proc.off('error', onError);
        proc.off('exit', onExit);
        signal?.removeEventListener('abort', onAbort);
      };
      const onError = (err: Error) => { cleanup(); reject(err); };
      const onAbort = () => onError(cancelled());
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        onError(new Error(`Camoufox server exited (${code ?? signal})`));
      };
      const onData = (chunk: Buffer | string) => {
        buf = (buf + chunk.toString()).slice(-16_384);
        // The launcher can terminate its endpoint with an ANSI escape sequence.
        // eslint-disable-next-line no-control-regex
        const match = buf.match(/ws:\/\/[^\s\x1b]+(?=[\s\x1b])/);
        if (match) { cleanup(); resolve(match[0]); }
      };
      const timer = setTimeout(() => onError(new Error(
        `Camoufox server produced no ws endpoint within ${CONNECT_TIMEOUT_MS / 1000}s`,
      )), CONNECT_TIMEOUT_MS);
      proc.stdout!.on('data', onData);
      proc.once('error', onError);
      proc.once('exit', onExit);
      signal?.addEventListener('abort', onAbort, { once: true });
    });

    rememberProcessTree(tree);
    let onAbort: (() => void) | undefined;
    let connecting: Promise<Browser> | undefined;
    let browser: Browser;
    try {
      if (signal?.aborted) throw cancelled();
      connecting = firefox.connect(wsEndpoint, { timeout: CONNECT_TIMEOUT_MS });
      browser = await (signal ? Promise.race([
        connecting,
        new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(cancelled());
          signal.addEventListener('abort', onAbort, { once: true });
          if (signal.aborted) onAbort();
        }),
      ]) : connecting);
    } catch (error) {
      // Cancellation cannot abort the underlying Playwright connection.
      // Dispose of a handle if it arrives after the race has rejected.
      if (signal?.aborted && connecting) void connecting.then(closeBrowser, () => {});
      const message = error instanceof Error ? error.message : String(error);
      // Do not preserve the original Playwright error or its stack/cause.
      throw new Error(message.split(wsEndpoint).join('[redacted]').replace(/wss?:\/\/[^\s]+/g, '[redacted]'));
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
    console.log('🦊 Camoufox server connected');
    let closing: Promise<void> | undefined;
    return {
      browser,
      close: () => closing ??= (async () => {
        rememberProcessTree(tree);
        await closeBrowser(browser);
        await stopServer(proc, tree);
      })(),
    };
  } catch (error) {
    await stopServer(proc, tree);
    throw error;
  }
}
