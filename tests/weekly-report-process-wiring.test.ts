jest.mock('../src/container', () => ({ createContainer: jest.fn() }));
jest.mock('../src/database/migrate', () => ({ runMigrations: jest.fn() }));
jest.mock('../src/database/db', () => ({ closeDatabase: jest.fn() }));
jest.mock('../src/modules/api/server', () => ({ startApiServer: jest.fn() }));
jest.mock('../src/modules/bot/bot', () => ({ createBot: jest.fn() }));
jest.mock('../src/config/env', () => ({
  env: { BOT_DELIVERY_MODE: 'polling', WEEKLY_SOURCE_REPORT_ENABLED: false, NODE_ENV: 'test' },
}));

import { createContainer } from '../src/container';
import { closeDatabase } from '../src/database/db';
import { runMigrations } from '../src/database/migrate';
import { startApiServer } from '../src/modules/api/server';
import { createBot } from '../src/modules/bot/bot';
import { env } from '../src/config/env';

describe('weekly report process ownership', () => {
  const weekly = { start: jest.fn(), stop: jest.fn() };
  const container = {
    db: {}, weeklySourceReportService: weekly,
    canonicalAlertsService: { start: jest.fn(), stop: jest.fn() },
    canonicalReviewAlertsService: { start: jest.fn(), stop: jest.fn() },
    analyticsRepo: { shutdown: jest.fn() },
    notifierService: { setApi: jest.fn() }, alertService: { setApi: jest.fn() },
  };
  const app = { close: jest.fn() };
  const bot = {
    api: { setMyCommands: jest.fn(), getWebhookInfo: jest.fn().mockResolvedValue({ url: '' }) },
    start: jest.fn(async (options: { onStart: (info: { username: string }) => void }) => options.onStart({ username: 'test' })),
    stop: jest.fn(), isRunning: jest.fn().mockReturnValue(true),
  };
  let handlers: Record<string, () => void>;
  beforeEach(() => {
    jest.clearAllMocks();
    weekly.stop.mockResolvedValue(undefined);
    handlers = {};
    jest.spyOn(process, 'on').mockImplementation((signal, listener) => {
      handlers[String(signal)] = listener as () => void;
      return process;
    });
    jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.mocked(createContainer).mockReturnValue(container as unknown as ReturnType<typeof createContainer>);
    jest.mocked(startApiServer).mockResolvedValue(app as unknown as Awaited<ReturnType<typeof startApiServer>>);
    jest.mocked(createBot).mockReturnValue(bot as unknown as ReturnType<typeof createBot>);
  });
  afterEach(() => jest.restoreAllMocks());

  test.each([
    ['webhook', true, 1], ['polling', true, 0], ['webhook', false, 0], ['polling', false, 0],
  ] as const)('API mode=%s enabled=%s starts weekly %i times', async (mode, enabled, count) => {
    env.BOT_DELIVERY_MODE = mode;
    env.WEEKLY_SOURCE_REPORT_ENABLED = enabled;
    const { runApi } = await import('../src/api');
    await runApi();
    expect(weekly.start).toHaveBeenCalledTimes(count);
    if (count) expect(jest.mocked(runMigrations).mock.invocationCallOrder[0]).toBeLessThan(weekly.start.mock.invocationCallOrder[0]);
  });

  test.each([true, false])('polling bot enabled=%s owns weekly report after API registration', async enabled => {
    env.BOT_DELIVERY_MODE = 'polling';
    env.WEEKLY_SOURCE_REPORT_ENABLED = enabled;
    const { runBot } = await import('../src/bot');
    await runBot();
    expect(weekly.start).toHaveBeenCalledTimes(enabled ? 1 : 0);
    if (enabled) expect(container.alertService.setApi.mock.invocationCallOrder[0]).toBeLessThan(weekly.start.mock.invocationCallOrder[0]);
  });

  test('webhook bot creates no container or report owner', async () => {
    env.BOT_DELIVERY_MODE = 'webhook';
    env.WEEKLY_SOURCE_REPORT_ENABLED = true;
    const { runBot } = await import('../src/bot');
    void runBot();
    expect(createContainer).not.toHaveBeenCalled();
    expect(weekly.start).not.toHaveBeenCalled();
  });

  test.each(['webhook', 'polling'] as const)('%s shutdown waits for report and ignores duplicate signals', async mode => {
    env.BOT_DELIVERY_MODE = mode;
    env.WEEKLY_SOURCE_REPORT_ENABLED = true;
    let finish!: () => void;
    weekly.stop.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
    if (mode === 'webhook') await (await import('../src/api')).runApi();
    else await (await import('../src/bot')).runBot();
    handlers.SIGTERM();
    handlers.SIGINT();
    handlers.SIGTERM();
    await new Promise(resolve => setImmediate(resolve));
    expect(weekly.stop).toHaveBeenCalledTimes(1);
    expect(closeDatabase).not.toHaveBeenCalled();
    finish();
    await new Promise(resolve => setImmediate(resolve));
    expect(closeDatabase).toHaveBeenCalledTimes(1);
  });

  test('shutdown during polling initialization does not start weekly scheduling', async () => {
    env.BOT_DELIVERY_MODE = 'polling';
    env.WEEKLY_SOURCE_REPORT_ENABLED = true;
    let finish!: (info: { url: string }) => void;
    bot.api.getWebhookInfo.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const running = (await import('../src/bot')).runBot();
    await new Promise(resolve => setImmediate(resolve));
    handlers.SIGTERM();
    finish({ url: '' });
    await running;
    expect(bot.start).not.toHaveBeenCalled();
    expect(weekly.start).not.toHaveBeenCalled();
  });

  test('bot stop rejection still drains the active report before closing SQLite', async () => {
    env.BOT_DELIVERY_MODE = 'polling';
    env.WEEKLY_SOURCE_REPORT_ENABLED = true;
    let finish!: () => void;
    weekly.stop.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
    bot.stop.mockRejectedValueOnce(new Error('network failure'));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await (await import('../src/bot')).runBot();
    handlers.SIGTERM();
    await new Promise(resolve => setImmediate(resolve));
    expect(closeDatabase).not.toHaveBeenCalled();
    finish();
    await new Promise(resolve => setImmediate(resolve));
    expect(closeDatabase).toHaveBeenCalledTimes(1);
    expect(process.exit).toHaveBeenCalledWith(1);
  });
});
