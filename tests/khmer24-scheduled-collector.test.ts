import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectScheduledKhmer24, writeKhmer24Diagnostic } from '../scripts/khmer24-scheduled-tick';
import type { scrapeTargetWithRecovery } from '../src/modules/parser/khmer24.scraper';

type ScrapeTarget = typeof scrapeTargetWithRecovery;
const launch = jest.fn();

describe('Khmer24 scheduled collector wiring', () => {
  it('requires full 2-day coverage of the three rental categories', async () => {
    const scrapeTarget = jest.fn<ReturnType<ScrapeTarget>, Parameters<ScrapeTarget>>(
      async (target, _max, _launch, _days, _full, discover) => {
        await discover?.(100);
        return [{ photos: [], raw_text: target.categorySlug }];
      },
    );
    const result = await collectScheduledKhmer24({ scrapeTarget, launch });
    expect(result.map(item => item.raw_text)).toEqual(['house-for-rent', 'apartment-for-rent', 'room-for-rent']);
    for (const call of scrapeTarget.mock.calls) {
      expect(call[1]).toBe(250);
      expect(call[3]).toBe(2);
      expect(call[4]).toBe(true);
    }
  });

  it('fails rather than returning partial coverage when discovery exceeds the aggregate cap', async () => {
    const scrapeTarget = jest.fn<ReturnType<ScrapeTarget>, Parameters<ScrapeTarget>>(
      async (_target, _max, _launch, _days, _full, discover) => {
        await discover?.(200);
        return [];
      },
    );
    await expect(collectScheduledKhmer24({ scrapeTarget, launch })).rejects.toThrow('discovery budget exceeded');
    expect(scrapeTarget).toHaveBeenCalledTimes(3);
  });

  it('propagates a category failure instead of delivering the successful prefix', async () => {
    const scrapeTarget = jest.fn<ReturnType<ScrapeTarget>, Parameters<ScrapeTarget>>()
      .mockResolvedValueOnce([{ photos: [], raw_text: 'first' }])
      .mockRejectedValueOnce(new Error('incomplete feed'));
    await expect(collectScheduledKhmer24({ scrapeTarget, launch })).rejects.toThrow('incomplete feed');
    expect(scrapeTarget).toHaveBeenCalledTimes(2);
  });

  it('closes an active browser when the collection deadline expires', async () => {
    let finish!: () => void;
    const close = jest.fn(async () => finish());
    const launchBrowser = jest.fn(async () => ({ browser: {} as never, close }));
    const scrapeTarget = jest.fn<ReturnType<ScrapeTarget>, Parameters<ScrapeTarget>>(
      async (_target, _max, start) => {
        await start!();
        await new Promise<void>(resolve => { finish = resolve; });
        return [];
      },
    );
    await expect(collectScheduledKhmer24({ scrapeTarget, launch: launchBrowser, timeoutMs: 30 }))
      .rejects.toThrow('deadline exceeded');
    expect(close).toHaveBeenCalled();
    expect(scrapeTarget).toHaveBeenCalledTimes(1);
  });
});

describe('Khmer24 hard deadline', () => {
  it('rejects even when closing the browser never settles the scraper', async () => {
    const close = jest.fn(async () => {});
    const scrapeTarget = jest.fn<ReturnType<ScrapeTarget>, Parameters<ScrapeTarget>>(
      async (_target, _max, start) => {
        await start!();
        return new Promise(() => {});
      },
    );
    const pending = collectScheduledKhmer24({
      scrapeTarget, launch: async () => ({ browser: {} as never, close }), timeoutMs: 20,
    });
    let guard: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        pending.catch(error => String(error)),
        new Promise(resolve => { guard = setTimeout(() => resolve('still hung'), 500); }),
      ]);
      expect(outcome).toContain('deadline exceeded');
    } finally { clearTimeout(guard); }
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes a browser whose launch finishes after cancellation', async () => {
    const controller = new AbortController();
    const close = jest.fn(async () => {});
    let finishLaunch!: () => void;
    const launch = jest.fn(async () => {
      await new Promise<void>(resolve => { finishLaunch = resolve; });
      return { browser: {} as never, close };
    });
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const scrapeTarget = jest.fn<ReturnType<ScrapeTarget>, Parameters<ScrapeTarget>>(
      async (_target, _max, start) => {
        const pending = start!();
        started();
        await pending;
        return [];
      },
    );
    const pending = expect(collectScheduledKhmer24({ scrapeTarget, launch, signal: controller.signal }))
      .rejects.toThrow('collection interrupted');
    await ready;
    controller.abort();
    finishLaunch();
    await pending;
    expect(close).toHaveBeenCalledTimes(1);
    expect(scrapeTarget).toHaveBeenCalledTimes(1);
  });

  it('bounds a hung teardown and does not continue to another category', async () => {
    const diagnostic = jest.fn();
    const close = jest.fn(() => new Promise<void>(() => {}));
    const scrapeTarget = jest.fn<ReturnType<ScrapeTarget>, Parameters<ScrapeTarget>>(
      async (_target, _max, start) => {
        const handle = await start!();
        await handle.close().catch(() => {});
        return [];
      },
    );
    await expect(collectScheduledKhmer24({
      scrapeTarget, launch: async () => ({ browser: {} as never, close }), cleanupTimeoutMs: 20, diagnostic,
    })).rejects.toThrow('browser cleanup failed');
    expect(close).toHaveBeenCalledTimes(1);
    expect(scrapeTarget).toHaveBeenCalledTimes(1);
    expect(diagnostic).toHaveBeenCalledWith('cleanup-failed');
  });
});

describe('Khmer24 scheduled diagnostics', () => {
  it('rotates bounded private diagnostics, including an oversized prior log', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'k24-diagnostics-'));
    try {
      const diagnostics = path.join(directory, 'diagnostics');
      fs.mkdirSync(diagnostics, { mode: 0o755 });
      const current = path.join(diagnostics, 'collector.log');
      fs.writeFileSync(current, 'x'.repeat(300 * 1024), { mode: 0o644 });
      writeKhmer24Diagnostic(diagnostics, 'collection-deadline');
      expect(fs.statSync(diagnostics).mode & 0o777).toBe(0o700);
      expect(fs.statSync(current).mode & 0o777).toBe(0o600);
      expect(fs.statSync(current + '.1').mode & 0o777).toBe(0o600);
      expect(fs.statSync(current + '.1').size).toBe(256 * 1024);
      expect(fs.readFileSync(current, 'utf8')).toContain('collection-deadline');
      expect(fs.statSync(current).size).toBeLessThan(256 * 1024);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
