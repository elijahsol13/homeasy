import { DatabaseSync } from 'node:sqlite';
import { createContainer } from '../src/container';
import { runMigrations } from '../src/database/migrate';
import { createBot } from '../src/modules/bot/bot';
import { env } from '../src/config/env';

describe('bot campaign attribution', () => {
  it('records only known tracked-link sources on /start, clearing source for unknown or plain starts', async () => {
    const db = new DatabaseSync(':memory:');
    runMigrations(db);
    const container = createContainer({ db });
    const link = container.trackedLinksRepo.createLink({ source: 'facebook', campaign: 'group_dec20' });
    const oldToken = env.BOT_TOKEN;
    env.BOT_TOKEN = '123456:test';
    try {
      const bot = createBot(container);
      bot.botInfo = { id: 123456, is_bot: true, first_name: 'Test', username: 'HomeasyTestBot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false } as typeof bot.botInfo;
      bot.api.config.use((async () => ({ ok: true, result: true })) as never);
      for (const [i, argument] of [link.slug, 'unknown123', ''].entries()) {
        await bot.handleUpdate({ update_id: i + 1, message: { message_id: i + 1, date: 1, chat: { id: 10, type: 'private', first_name: 'Test' }, from: { id: 10, is_bot: false, first_name: 'Test' }, text: `/start${argument ? ` ${argument}` : ''}`, entities: [{ type: 'bot_command', offset: 0, length: 6 }] } });
      }
      const rows = db.prepare("SELECT metadata FROM usage_events WHERE event_type='bot_command' ORDER BY id").all() as unknown as Array<{ metadata: string }>;
      expect(rows.map((row) => JSON.parse(row.metadata))).toEqual([
        { command: '/start', source: 'facebook', campaign: 'group_dec20' },
        { command: '/start', source: 'unknown' },
        { command: '/start', source: 'unknown' },
      ]);
      await bot.handleUpdate({ update_id: 4, message: { message_id: 4, date: 1, chat: { id: 10, type: 'private', first_name: 'Test' }, from: { id: 10, is_bot: false, first_name: 'Test' }, text: `/start ${link.slug}`, entities: [{ type: 'bot_command', offset: 0, length: 6 }] } });
      container.analyticsRepo.trackEvent({ telegramId: 10, eventType: 'listing_view', metadata: { listing_public_ref: 'HM-123', surface: 'miniapp' } });
      const view = db.prepare("SELECT metadata FROM usage_events WHERE event_type='listing_view'").get() as unknown as { metadata: string };
      expect(JSON.parse(view.metadata)).toEqual({ listing_public_ref: 'HM-123', surface: 'miniapp', bot_start_source: 'facebook', bot_start_campaign: 'group_dec20' });
      await bot.handleUpdate({ update_id: 5, message: { message_id: 5, date: 1, chat: { id: 10, type: 'private', first_name: 'Test' }, from: { id: 10, is_bot: false, first_name: 'Test' }, text: '/start', entities: [{ type: 'bot_command', offset: 0, length: 6 }] } });
      container.analyticsRepo.trackEvent({ telegramId: 10, eventType: 'contact_granted', metadata: { listing_public_ref: 'HM-123' } });
      const contact = db.prepare("SELECT metadata FROM usage_events WHERE event_type='contact_granted'").get() as unknown as { metadata: string };
      expect(JSON.parse(contact.metadata)).toEqual({ listing_public_ref: 'HM-123', bot_start_source: 'unknown' });
      db.prepare("UPDATE usage_events SET created_at = datetime('now', '-8 days') WHERE event_type='bot_command'").run();
      container.analyticsRepo.trackEvent({ telegramId: 10, eventType: 'listing_view', metadata: { listing_public_ref: 'HM-123' } });
      const expired = db.prepare("SELECT metadata FROM usage_events WHERE event_type='listing_view' ORDER BY id DESC LIMIT 1").get() as unknown as { metadata: string };
      expect(JSON.parse(expired.metadata)).toEqual({ listing_public_ref: 'HM-123', bot_start_source: 'unknown' });
    } finally {
      env.BOT_TOKEN = oldToken;
      db.close();
    }
  });
});
