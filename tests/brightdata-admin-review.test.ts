import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Bot } from 'grammy';
import { BrightDataJobStore, buildBrightDataPlan } from '../src/services/brightdata-job-control';
import { createAdminHandler } from '../src/modules/bot/handlers/admin.handler';
import type { AppContainer } from '../src/container';
import type { MyContext } from '../src/modules/bot/session';
import { env } from '../src/config/env';

test('only an admin can confirm closing the exact reviewed job', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homeasy-admin-review-'));
  const previous = process.env.BRIGHTDATA_CONTROL_DB;
  const previousAdmins = [...env.ADMIN_IDS];
  env.ADMIN_IDS.splice(0, env.ADMIN_IDS.length, 1);
  process.env.BRIGHTDATA_CONTROL_DB = path.join(dir, 'control.sqlite');
  const store = new BrightDataJobStore(process.env.BRIGHTDATA_CONTROL_DB);
  const job = store.enqueue(buildBrightDataPlan('top3', 100), 1, 1, 'test');
  store.update(job.id, 'needs_review', { error: 'classification failure' });
  const bot = new Bot<MyContext>('123456:test');
  bot.botInfo = { id: 123456, is_bot: true, first_name: 'Test', username: 'HomeasyTestBot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false } as typeof bot.botInfo;
  const calls: Array<{ method: string; payload: any }> = [];
  bot.api.config.use((async (_prev: unknown, method: string, payload: unknown) => { calls.push({ method, payload }); return { ok: true, result: true }; }) as never);
  bot.use(createAdminHandler({ usersRepo: { findByTelegramId: (id: number) => ({ role: id === 1 ? 'admin' : 'user' }) } } as unknown as AppContainer));
  const press = async (id: number, data: string) => bot.handleUpdate({ update_id: calls.length + 1, callback_query: { id: String(calls.length + 1), from: { id, is_bot: false, first_name: 'Test' }, chat_instance: 'test', data, message: { message_id: 1, date: 1, chat: { id, type: 'private', first_name: 'Test' }, text: 'status' } } });
  try {
    await press(1, 'bd:status');
    expect(JSON.stringify(calls)).toContain(`bd:review:${job.id}`);
    await press(2, `bd:review-confirm:${job.id}`);
    expect(store.get(job.id)?.status).toBe('needs_review');
    await press(1, `bd:review:${job.id}`);
    expect(JSON.stringify(calls)).toContain('платные');
    expect(store.get(job.id)?.status).toBe('needs_review');
    await press(1, `bd:review-confirm:${job.id}`);
    expect(store.get(job.id)?.status).toBe('failed');
    expect(store.get(job.id)?.error).toMatch(/admin/i);
  } finally {
    store.close();
    env.ADMIN_IDS.splice(0, env.ADMIN_IDS.length, ...previousAdmins);
    if (previous === undefined) delete process.env.BRIGHTDATA_CONTROL_DB; else process.env.BRIGHTDATA_CONTROL_DB = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
