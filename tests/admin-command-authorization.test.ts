import { Bot } from 'grammy';
import { createAdminHandler } from '../src/modules/bot/handlers/admin.handler';
import { env } from '../src/config/env';
import type { AppContainer } from '../src/container';
import type { MyContext } from '../src/modules/bot/session';

test('database admin role and owner messages in a group cannot execute any admin command', async () => {
  const oldAdmins = [...env.ADMIN_IDS];
  env.ADMIN_IDS.splice(0, env.ADMIN_IDS.length, 11);
  const findByTelegramId = jest.fn(() => ({ role: 'admin' }));
  const bot = new Bot<MyContext>('123456:test');
  bot.botInfo = { id: 123456, is_bot: true, first_name: 'Test', username: 'HomeasyTestBot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false } as typeof bot.botInfo;
  const replies: string[] = [];
  bot.api.config.use((async (_p: unknown, _method: string, payload: { text?: string }) => { if (payload.text) replies.push(payload.text); return { ok: true, result: true }; }) as never);
  bot.use(createAdminHandler({ usersRepo: { findByTelegramId } } as unknown as AppContainer));
  const commands = ['admin', 'brightdata', 'scraper', 'ingest_json', 'stats', 'backup', 'enrich', 'broadcast'];
  try {
    for (const [index, command] of commands.entries()) {
      const text = `/${command}`;
      for (const [id, chat] of [[12, { id: 12, type: 'private', first_name: 'T' }], [11, { id: -1, type: 'supergroup', title: 'Group' }]] as const) {
        await bot.handleUpdate({ update_id: index * 2 + id, message: { message_id: index + 1, date: 1, chat, from: { id, is_bot: false, first_name: 'T' }, text, entities: [{ type: 'bot_command', offset: 0, length: text.length }] } });
      }
    }
    expect(replies).toHaveLength(commands.length * 2);
    expect(replies.every(text => text.includes('⛔'))).toBe(true);
    expect(findByTelegramId).not.toHaveBeenCalled();
    await bot.handleUpdate({ update_id: 500, message: { message_id: 500, date: 1, chat: { id: 11, type: 'private', first_name: 'T' }, from: { id: 11, is_bot: false, first_name: 'T' }, text: '/admin', entities: [{ type: 'bot_command', offset: 0, length: 6 }] } });
    expect(replies[replies.length - 1]).toContain('Админ-меню');
  } finally { env.ADMIN_IDS.splice(0, env.ADMIN_IDS.length, ...oldAdmins); }
});

test('stale admin buttons cannot be used by an unconfigured database admin or in a group', async () => {
  const oldAdmins = [...env.ADMIN_IDS];
  env.ADMIN_IDS.splice(0, env.ADMIN_IDS.length, 11);
  const bot = new Bot<MyContext>('123456:test');
  bot.botInfo = { id: 123456, is_bot: true, first_name: 'Test', username: 'HomeasyTestBot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false } as typeof bot.botInfo;
  const methods: string[] = [];
  bot.api.config.use((async (_p: unknown, method: string) => { methods.push(method); return { ok: true, result: true }; }) as never);
  bot.use(createAdminHandler({ usersRepo: { findByTelegramId: () => ({ role: 'admin' }) } } as unknown as AppContainer));
  const callbacks = ['admin:menu', 'cb:admin:menu', 'bd:open', 'bd:status', 'bd:cancel', 'bd:scope:all',
    'bd:p:all:100', 'bd:go:all:100:2026-12-21', 'cb:admin:stats', 'cb:admin:backup', 'cb:admin:enrich',
    'cb:admin:ingest_help', 'cb:admin:scraper_help', 'cb:admin:broadcast_help', 'cb:admin:review:approve:1'];
  try {
    for (const [index, data] of callbacks.entries()) {
      for (const [id, chat] of [[12, { id: 12, type: 'private', first_name: 'T' }], [11, { id: -1, type: 'supergroup', title: 'G' }]] as const) {
        await bot.handleUpdate({ update_id: index * 2 + id, callback_query: { id: `${index}-${id}`, from: { id, is_bot: false, first_name: 'T' }, chat_instance: 'fixture', data, message: { message_id: 1, date: 1, chat, text: 'old menu' } } });
      }
    }
    expect(methods).toHaveLength(callbacks.length * 2);
    expect(methods.every(method => method === 'answerCallbackQuery')).toBe(true);
  } finally { env.ADMIN_IDS.splice(0, env.ADMIN_IDS.length, ...oldAdmins); }
});
