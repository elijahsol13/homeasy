import { Bot } from 'grammy';
import { createStartHandler } from '../src/modules/bot/handlers/start.handler';
import { createCallbacksHandler } from '../src/modules/bot/handlers/callbacks.handler';
import { env } from '../src/config/env';
import type { AppContainer } from '../src/container';
import type { MyContext } from '../src/modules/bot/session';

test('main menu shows admin button only to configured owner in private chat', async () => {
  const oldAdmins = [...env.ADMIN_IDS];
  env.ADMIN_IDS.splice(0, env.ADMIN_IDS.length, 11);
  const repo = { upsertUser: jest.fn(() => ({ role: 'admin', alerts_paused: 0 })), findByTelegramId: jest.fn(() => ({ role: 'admin', alerts_paused: 0 })) };
  const container = { usersRepo: repo } as unknown as AppContainer;
  const bot = new Bot<MyContext>('123456:test');
  bot.botInfo = { id: 123456, is_bot: true, first_name: 'Test', username: 'HomeasyTestBot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false } as typeof bot.botInfo;
  const payloads: Array<{ reply_markup?: unknown }> = [];
  bot.api.config.use((async (_p: unknown, _method: string, payload: { reply_markup?: unknown }) => { payloads.push(payload); return { ok: true, result: true }; }) as never);
  bot.use(async (ctx, next) => { ctx.container = container; await next(); });
  bot.use(createStartHandler(container));
  bot.use(createCallbacksHandler(container));
  const send = async (updateId: number, id: number, chat: { id: number; type: 'private'; first_name: string } | { id: number; type: 'supergroup'; title: string }) => {
    await bot.handleUpdate({ update_id: updateId, message: { message_id: updateId, date: 1, chat, from: { id, is_bot: false, first_name: 'T' }, text: '/menu', entities: [{ type: 'bot_command', offset: 0, length: 5 }] } });
    return JSON.stringify(payloads[payloads.length - 1]?.reply_markup);
  };
  try {
    expect(await send(1, 12, { id: 12, type: 'private', first_name: 'T' })).not.toContain('cb:admin:menu');
    expect(await send(2, 11, { id: -1, type: 'supergroup', title: 'G' })).not.toContain('cb:admin:menu');
    expect(await send(3, 11, { id: 11, type: 'private', first_name: 'T' })).toContain('cb:admin:menu');
  } finally { env.ADMIN_IDS.splice(0, env.ADMIN_IDS.length, ...oldAdmins); }
});
