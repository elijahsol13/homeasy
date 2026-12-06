import { Api, GrammyError, HttpError } from 'grammy';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createContainer } from '../src/container';
import { env } from '../src/config/env';
import { runMigrations } from '../src/database/migrate';
import { AlertService } from '../src/services/alert.service';

const rejection = (code: number, retryAfter?: number) => new GrammyError('rejected', {
  ok: false, error_code: code, description: 'rejected',
  parameters: retryAfter === undefined ? {} : { retry_after: retryAfter },
}, 'sendMessage', {});

describe('weekly report Telegram delivery', () => {
  const sendMessage = jest.fn();
  const api = { sendMessage } as unknown as Api;
  const alert = new AlertService(api, [11, 22]);

  beforeEach(() => sendMessage.mockReset());

  test('sends one plain-text message to the requested recipient', async () => {
    sendMessage.mockResolvedValue({});
    await expect(alert.sendWeeklySourceReport(33, '<b>literal & text</b>')).resolves.toEqual({ status: 'sent' });
    expect(sendMessage.mock.calls).toEqual([[33, '<b>literal & text</b>']]);
  });

  test('definite Telegram rejection is terminal', async () => {
    sendMessage.mockRejectedValue(rejection(403));
    await expect(alert.sendWeeklySourceReport(33, 'report')).resolves.toEqual({ status: 'failed' });
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  test('Telegram rate limit carries its retry delay', async () => {
    sendMessage.mockRejectedValue(rejection(429, 42));
    await expect(alert.sendWeeklySourceReport(33, 'report')).resolves.toEqual({ status: 'retry', retryAfterMs: 42000 });
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  test.each([new HttpError('network', new Error('private transport details')), new Error('unknown')])(
    'ambiguous delivery propagates a sanitized rejection (%s)', async error => {
      sendMessage.mockRejectedValue(error);
      await expect(alert.sendWeeklySourceReport(33, 'report')).rejects.toThrow('Weekly report delivery uncertain');
      expect(sendMessage).toHaveBeenCalledTimes(1);
    },
  );

  test('invalid recipient or missing API is a definite local failure', async () => {
    const previous = env.BOT_TOKEN;
    try {
      env.BOT_TOKEN = undefined;
      await expect(new AlertService(undefined, []).sendWeeklySourceReport(33, 'report')).resolves.toEqual({ status: 'failed' });
      await expect(alert.sendWeeklySourceReport(0, 'report')).resolves.toEqual({ status: 'failed' });
      expect(sendMessage).not.toHaveBeenCalled();
    } finally { env.BOT_TOKEN = previous; }
  });

  test('composition uses the configured single recipient, current API and persisted delivery', async () => {
    const previous = { enabled: env.WEEKLY_SOURCE_REPORT_ENABLED, recipient: env.WEEKLY_SOURCE_REPORT_RECIPIENT_ID };
    const previousLedger = process.env.BRIGHTDATA_CONTROL_DB;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-report-wiring-'));
    process.env.BRIGHTDATA_CONTROL_DB = path.join(dir, 'missing.sqlite');
    env.WEEKLY_SOURCE_REPORT_ENABLED = true;
    env.WEEKLY_SOURCE_REPORT_RECIPIENT_ID = 33;
    const container = createContainer({ dbPath: ':memory:', api });
    const replacement = jest.fn().mockResolvedValue({});
    try {
      runMigrations(container.db);
      container.alertService.setApi({ sendMessage: replacement } as unknown as Api);
      const deadline = Date.parse('2026-12-06T13:00:00Z');
      container.db.prepare('UPDATE weekly_source_report_rollout SET activated_at_ms=?').run(deadline - 1);
      await container.weeklySourceReportService.tick(deadline);
      expect(sendMessage).not.toHaveBeenCalled();
      expect(replacement).toHaveBeenCalledTimes(1);
      expect(replacement).toHaveBeenCalledWith(33, expect.stringContaining('Khmer24'));
      expect(container.db.prepare('SELECT recipient,status FROM weekly_source_report_deliveries').all()).toEqual([
        expect.objectContaining({ recipient: 33, status: 'sent' }),
      ]);
    } finally {
      await container.weeklySourceReportService.stop();
      await container.analyticsRepo.shutdown();
      container.db.close();
      env.WEEKLY_SOURCE_REPORT_ENABLED = previous.enabled;
      env.WEEKLY_SOURCE_REPORT_RECIPIENT_ID = previous.recipient;
      if (previousLedger === undefined) delete process.env.BRIGHTDATA_CONTROL_DB;
      else process.env.BRIGHTDATA_CONTROL_DB = previousLedger;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
