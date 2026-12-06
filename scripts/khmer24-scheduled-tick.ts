import type { RawListing } from '../src/modules/parser/schemas';
import path from 'node:path';
import fs from 'node:fs';
import type { CamoufoxBrowser } from '../src/modules/parser/camoufox-server';
import type { Khmer24RequestCounts } from '../src/modules/parser/khmer24.scraper';
import { KHMER24_MAX_LISTINGS } from '../src/modules/parser/khmer24-run-summary';

const FEED_LIMIT = 250;
const COLLECTION_TIMEOUT_MS = 45 * 60_000;
const CLEANUP_TIMEOUT_MS = 35_000;
const LOG_LIMIT = 256 * 1024;

type DiagnosticEvent = 'tick-start' | 'tick-finished' | 'tick-failed' | 'collection-start' |
  'category-start' | 'category-discovered' | 'category-finished' | 'category-request-counts' | 'collection-finished' |
  'collection-deadline' | 'collection-interrupted' | 'collection-failed' | 'cleanup-failed';
type Diagnostic = (event: DiagnosticEvent, category?: number, count?: number, requestCounts?: Khmer24RequestCounts) => void;

/** Keep only fixed operational events and numeric counts; never store raw scraper output. */
export function writeKhmer24Diagnostic(directory: string, event: DiagnosticEvent, category?: number, count?: number, requestCounts?: Khmer24RequestCounts): void {
  const counters = requestCounts && {
    categoryAttempts: requestCounts.categoryAttempts,
    feedNavigations: requestCounts.feedNavigations,
    detailNavigations: requestCounts.detailNavigations,
    observedRequests: requestCounts.observedRequests,
    responses: requestCounts.responses,
    failedRequests: requestCounts.failedRequests,
    routedContinued: requestCounts.routedContinued,
    routedBlocked: requestCounts.routedBlocked,
  };
  if (counters && !Object.values(counters).every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error('Invalid Khmer24 diagnostic counters');
  }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(directory).isDirectory()) throw new Error('Invalid diagnostic directory');
  fs.chmodSync(directory, 0o700);
  const filename = path.join(directory, 'collector.log');
  const line = JSON.stringify({ at: new Date().toISOString(), event, category, count, requestCounts: counters }) + '\n';
  const open = () => fs.openSync(filename, fs.constants.O_WRONLY | fs.constants.O_CREAT |
    fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600);
  let fd = open();
  try {
    fs.fchmodSync(fd, 0o600);
    if (fs.fstatSync(fd).size + Buffer.byteLength(line) > LOG_LIMIT) {
      if (fs.fstatSync(fd).size > LOG_LIMIT) fs.ftruncateSync(fd, LOG_LIMIT);
      fs.closeSync(fd);
      fd = -1;
      fs.renameSync(filename, filename + '.1');
      fd = open();
      fs.fchmodSync(fd, 0o600);
    }
    fs.writeSync(fd, line);
  } finally {
    if (fd !== -1) fs.closeSync(fd);
  }
}

async function boundedCleanup<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Khmer24 browser cleanup timed out')), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

export async function collectScheduledKhmer24(options?: {
  scrapeTarget?: typeof import('../src/modules/parser/khmer24.scraper').scrapeTargetWithRecovery;
  launch?: () => Promise<CamoufoxBrowser>;
  timeoutMs?: number;
  cleanupTimeoutMs?: number;
  signal?: AbortSignal;
  diagnostic?: Diagnostic;
}): Promise<RawListing[]> {
  const { KHMER24_TARGETS, scrapeTargetWithRecovery, K24_DEVICE_PATH } = await import('../src/modules/parser/khmer24.scraper');
  const { launchKhmer24Camoufox } = await import('../src/modules/parser/khmer24-browser');
  const scrapeTarget = options?.scrapeTarget ?? scrapeTargetWithRecovery;
  const controller = new AbortController();
  const launchOptions = { headless: true, devicePath: K24_DEVICE_PATH, signal: controller.signal, manageProcessTree: true };
  const launch = options?.launch ?? (() => launchKhmer24Camoufox(launchOptions));
  const diagnostic = options?.diagnostic ?? (() => {});
  const cleanupTimeout = options?.cleanupTimeoutMs ?? CLEANUP_TIMEOUT_MS;
  let active: CamoufoxBrowser | undefined;
  let launching: Promise<CamoufoxBrowser> | undefined;
  let cancellation: Error | undefined;
  let cleanupFailed = false;
  let activeRequestCounts: { category: number; stats: Khmer24RequestCounts } | undefined;
  const flushRequestCounts = () => {
    if (!activeRequestCounts) return;
    const { category, stats } = activeRequestCounts;
    activeRequestCounts = undefined;
    diagnostic('category-request-counts', category, undefined, { ...stats });
  };
  const closings = new WeakMap<CamoufoxBrowser, Promise<void>>();
  const checkDeadline = () => {
    if (cancellation) throw cancellation;
  };
  const close = (handle: CamoufoxBrowser): Promise<void> => {
    let closing = closings.get(handle);
    if (!closing) {
      closing = boundedCleanup(Promise.resolve().then(() => handle.close()), cleanupTimeout)
        .catch(error => { cleanupFailed = true; diagnostic('cleanup-failed'); throw error; })
        .finally(() => { if (active === handle) active = undefined; });
      closings.set(handle, closing);
    }
    return closing;
  };
  let rejectDeadline!: (error: Error) => void;
  const deadline = new Promise<never>((_resolve, reject) => { rejectDeadline = reject; });
  const cancel = (interrupted: boolean) => {
    if (cancellation) return;
    cancellation = new Error(interrupted ? 'Khmer24 collection interrupted' : 'Khmer24 collection deadline exceeded');
    diagnostic(interrupted ? 'collection-interrupted' : 'collection-deadline');
    controller.abort();
    rejectDeadline(cancellation);
  };
  const onInterrupt = () => cancel(true);
  const timer = setTimeout(() => cancel(false), options?.timeoutMs ?? COLLECTION_TIMEOUT_MS);
  options?.signal?.addEventListener('abort', onInterrupt, { once: true });
  if (options?.signal?.aborted) onInterrupt();
  const launchWithinDeadline = async (): Promise<CamoufoxBrowser> => {
    checkDeadline();
    if (cleanupFailed) throw new Error('Khmer24 browser cleanup failed');
    const pending = launch().then(async handle => {
      active = handle;
      if (cancellation) { await close(handle); checkDeadline(); }
      return { browser: handle.browser, close: () => close(handle) };
    });
    launching = pending;
    try { return await pending; }
    finally { if (launching === pending) launching = undefined; }
  };
  const collect = async () => {
    let remaining = KHMER24_MAX_LISTINGS;
    const listings: RawListing[] = [];
    diagnostic('collection-start');
    for (const [category, target] of KHMER24_TARGETS.entries()) {
      checkDeadline();
      diagnostic('category-start', category);
      const stats: Khmer24RequestCounts = {
        categoryAttempts: 0, feedNavigations: 0, detailNavigations: 0,
        observedRequests: 0, responses: 0, failedRequests: 0, routedContinued: 0, routedBlocked: 0,
      };
      activeRequestCounts = { category, stats };
      let result: RawListing[];
      try {
        result = await scrapeTarget(target, FEED_LIMIT, launchWithinDeadline, 2, true, count => {
          checkDeadline();
          if (count > remaining) throw new Error('Khmer24 discovery budget exceeded');
          remaining -= count;
          diagnostic('category-discovered', category, count);
        }, stats);
      } finally {
        flushRequestCounts();
      }
      checkDeadline();
      if (cleanupFailed) throw new Error('Khmer24 browser cleanup failed');
      listings.push(...result);
      diagnostic('category-finished', category, result.length);
    }
    return listings;
  };
  try {
    const result = await Promise.race([collect(), deadline]);
    diagnostic('collection-finished', undefined, result.length);
    return result;
  } catch (error) {
    if (!cancellation) diagnostic('collection-failed');
    throw error;
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener('abort', onInterrupt);
    try {
      if (active) await close(active);
      // A launch can be in progress when the timer fires. The real launcher
      // aborts startup and stops its group; a late handle is closed above.
      if (launching) await boundedCleanup(launching.catch(() => {}), cleanupTimeout);
      if (cleanupFailed) throw new Error('Khmer24 browser cleanup failed');
    } finally {
      flushRequestCounts();
    }
  }
}

export async function scheduledKhmer24Tick(collect: () => Promise<RawListing[]>, signal?: AbortSignal): Promise<void> {
  const { env } = await import('../src/config/env');
  const { runKhmer24Tick } = await import('../src/modules/parser/khmer24-schedule');
  if (!env.K24_INGEST_URL || !env.K24_INGEST_TOKEN) throw new Error('Khmer24 ingest configuration missing');
  await runKhmer24Tick({
    directory: path.resolve('data/k24_schedule'),
    url: env.K24_INGEST_URL,
    token: env.K24_INGEST_TOKEN,
    collect,
    signal,
  });
}

if (require.main === module) {
  const controller = new AbortController();
  const diagnostic: Diagnostic = (event, category, count, requestCounts) => {
    try { writeKhmer24Diagnostic(path.resolve('data/k24_schedule/diagnostics'), event, category, count, requestCounts); }
    catch { console.error('Khmer24 diagnostic write failed'); }
  };
  void (async () => {
    const { env } = await import('../src/config/env');
    if (!env.K24_SCHEDULE_ENABLED || env.HOMEASY_DEPLOYMENT_ROLE === 'vps' || process.platform !== 'darwin') {
      console.error('Khmer24 scheduled collection is disabled or not on the Mac.');
      return 78;
    }
    process.once('SIGTERM', () => controller.abort());
    process.once('SIGINT', () => controller.abort());
    diagnostic('tick-start');
    await scheduledKhmer24Tick(() => collectScheduledKhmer24({ signal: controller.signal, diagnostic }), controller.signal);
    diagnostic('tick-finished');
    return controller.signal.aborted ? 1 : 0;
  })().catch(() => {
    diagnostic('tick-failed');
    console.error('Khmer24 scheduled tick failed');
    return 1;
  }).then(code => {
    // Scheduler state and acknowledgements are already persisted and its lock
    // is released. Abandoned scraper promises must not keep launchd busy.
    process.exit(code);
  });
}
