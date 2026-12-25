import { brightDataNotificationRecipient } from '../src/services/brightdata-notifications';
import { sendNotification } from '../src/brightdata-worker';
import type { BrightDataJob } from '../src/services/brightdata-job-control';

test('scheduled jobs notify the configured private report recipient', () => {
  expect(brightDataNotificationRecipient(0, '12345')).toBe(12345);
});

test('manual jobs reply only to their original chat', () => {
  expect(brightDataNotificationRecipient(-998, '12345')).toBe(-998);
});

test('scheduled jobs fail closed when no valid recipient is configured', () => {
  expect(brightDataNotificationRecipient(0, undefined)).toBeUndefined();
  expect(brightDataNotificationRecipient(0, '0')).toBeUndefined();
  expect(brightDataNotificationRecipient(0, '123junk')).toBeUndefined();
});

test('scheduled outcome is sent to the configured recipient without contacting Telegram in the test', async () => {
  const oldToken = process.env.BOT_TOKEN;
  const oldRecipient = process.env.WEEKLY_SOURCE_REPORT_RECIPIENT_ID;
  process.env.BOT_TOKEN = 'fixture-token';
  process.env.WEEKLY_SOURCE_REPORT_RECIPIENT_ID = '12345';
  const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true } as Response);
  try {
    await sendNotification({ chatId: 0 } as BrightDataJob, 'fixture result');
    const request = fetchMock.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(String(request.body))).toEqual({ chat_id: 12345, text: 'fixture result' });
  } finally {
    fetchMock.mockRestore();
    if (oldToken === undefined) delete process.env.BOT_TOKEN; else process.env.BOT_TOKEN = oldToken;
    if (oldRecipient === undefined) delete process.env.WEEKLY_SOURCE_REPORT_RECIPIENT_ID; else process.env.WEEKLY_SOURCE_REPORT_RECIPIENT_ID = oldRecipient;
  }
});
