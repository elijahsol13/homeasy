import { Composer, InlineKeyboard } from 'grammy';
import type { MyContext } from '../session';
import type { AppContainer } from '../../../container';
import { createDatabaseBackup } from '../../../database/backup';
import { runEnrichment } from '../../../database/enrich-properties';
import { adminMenuKeyboard, adminBackKeyboard } from '../keyboards/admin.keyboard';
import { getScraperSettings, saveScraperSettings } from '../../../services/settings';
import { BrightDataJobStore, buildBrightDataPlan, type BrightDataScope } from '../../../services/brightdata-job-control';
import { isPrivateBotAdmin } from '../admin-access';

export function createAdminHandler(container: AppContainer): Composer<MyContext> {
  const handler = new Composer<MyContext>();

  // ─── Guard ────────────────────────────────────────────────────────────────────

  function isAdmin(ctx: MyContext): boolean {
    return isPrivateBotAdmin(ctx.from?.id, ctx.chat);
  }

  // ─── Bright Data collection (VPS worker, manual paid confirmation) ──────────
  function brightDataMenu(): InlineKeyboard {
    return new InlineKeyboard()
      .text('🔥 14 дней · 3 лучшие группы', 'bd:scope:top3').row()
      .text('🌐 30 дней · все публичные группы', 'bd:scope:all').row()
      .text('📊 Статус', 'bd:status').row()
      .text('◀️ Админка', 'cb:admin:menu');
  }

  function brightDataOptions(scope: BrightDataScope): InlineKeyboard {
    return new InlineKeyboard().text('100', `bd:p:${scope}:100`)
      .text('500', `bd:p:${scope}:500`).text('1000', `bd:p:${scope}:1000`).row()
      .text('◀️ Сценарии', 'bd:open');
  }

  function safeHtml(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function brightDataStatus(): { text: string; keyboard: InlineKeyboard } {
    const store = new BrightDataJobStore();
    try {
      const job = store.latest();
      if (!job) return { text: '📥 Bright Data: заданий пока не было.', keyboard: brightDataMenu() };
      const states: Record<string, string> = {
        queued: '⏳ В очереди', collecting: '📥 Сбор постов', classifying: '🤖 AI, нормализация и загрузка',
        completed: '✅ Завершено', cancelled: '⏹ Остановлено', failed: '❌ Ошибка', needs_review: '⚠️ Нужна ручная проверка',
      };
      const received = job.result?.recordsReceived;
      const text = `📥 <b>Bright Data — ${states[job.status]}</b>\n\n` +
        `Запрошено: до ${job.budget} записей · ${job.groupCount} групп\n` +
        `Окно: ${job.startDate} — ${job.endDate} (Камбоджа)\n` +
        `Задача: <code>${job.runId}</code>\n` +
        (received !== undefined ? `Получено: ${received}\n` : '') +
        (job.result?.totalUniqueSupply !== undefined ? `Уникальных supply: ${job.result.totalUniqueSupply}; demand: ${job.result.totalUniqueDemand}\n` : '') +
        (job.cancelRequested && job.status === 'collecting' ? '⏹ Остановка запрошена: уже отправленный запрос завершится.\n' : '') +
        (job.error ? `\n⚠️ ${safeHtml(job.error.slice(0, 350))}` : '') +
        '\nРезультат обработки может требовать модерации перед появлением в каталоге.';
      const keyboard = new InlineKeyboard().text('🔄 Обновить', 'bd:status').row();
      if (job.status === 'needs_review') {
        keyboard.text('🔓 Закрыть после проверки', `bd:review:${job.id}`).row();
      }
      if (['queued', 'collecting'].includes(job.status) && !job.cancelRequested) {
        keyboard.text('⏹ Остановить следующие запросы', 'bd:cancel').row();
      }
      keyboard.text('◀️ Bright Data', 'bd:open');
      return { text, keyboard };
    } finally { store.close(); }
  }

  async function brightDataReply(ctx: MyContext, text: string, keyboard: InlineKeyboard): Promise<void> {
    if (ctx.callbackQuery?.message) {
      await ctx.answerCallbackQuery();
      try { await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard }); return; }
      catch { /* Telegram rejects unmodified text; send a fresh message. */ }
    }
    await ctx.reply(text, { parse_mode: 'HTML', reply_markup: keyboard });
  }

  handler.command('brightdata', async (ctx) => {
    if (!isAdmin(ctx)) { await ctx.reply('⛔ Только для администраторов.'); return; }
    const parts = ctx.message?.text?.trim().split(/\s+/).slice(1) ?? [];
    if (parts[0] === 'status') {
      const { text, keyboard } = brightDataStatus();
      await brightDataReply(ctx, text, keyboard);
      return;
    }
    const scope: BrightDataScope = parts[0] === 'all' ? 'all' : 'top3';
    const count = Number(parts[0] === 'all' ? parts[1] : parts[0]);
    if ([100, 500, 1000].includes(count)) {
      const plan = buildBrightDataPlan(scope, count);
      await brightDataReply(ctx, `📋 <b>Предпросмотр Bright Data</b>\n\n` +
        `${scope === 'top3' ? '3 наиболее результативные группы' : '16 известных публичных групп'}\n` +
        `📅 ${plan.startDate} — ${plan.endDate}\n` +
        `Лимит: до ${plan.budget} записей, до ${plan.maxRequests} платных запросов (по ${plan.perGroupLimit} на группу).\n\n` +
        '⚠️ Bright Data и AI могут списать средства. Точная стоимость и доступный баланс не проверены. ' +
        'Количество новых объявлений может быть меньше; приватные группы исключены.',
        new InlineKeyboard().text('✅ Подтвердить платный запуск', `bd:go:${scope}:${count}:${plan.endDate}`)
          .row().text('◀️ Отмена', 'bd:open'));
      return;
    }
    await brightDataReply(ctx, '📥 <b>Bright Data / Facebook</b>\n\nВыбери сценарий и лимит. ' +
      'Команда: <code>/brightdata 1000</code> (3 группы, 14 дней), ' +
      '<code>/brightdata all 500</code> (все публичные, 30 дней), ' +
      '<code>/brightdata status</code>.\n\nРучной запуск требует подтверждения; автоматические сборы зависят от настроенного расписания.', brightDataMenu());
  });

  handler.callbackQuery('bd:open', async (ctx) => {
    if (!isAdmin(ctx)) { await ctx.answerCallbackQuery({ text: '⛔ Только администратор', show_alert: true }); return; }
    await brightDataReply(ctx, '📥 <b>Bright Data</b>\nВыбери период и группы. Потом укажи лимит постов.', brightDataMenu());
  });

  handler.callbackQuery(/^bd:scope:(top3|all)$/, async (ctx) => {
    if (!isAdmin(ctx)) { await ctx.answerCallbackQuery({ text: '⛔ Только администратор', show_alert: true }); return; }
    const scope = ctx.match[1] as BrightDataScope;
    await brightDataReply(ctx, scope === 'top3' ? '🔥 14 дней, 3 самые результативные группы. Сколько постов запросить?' :
      '🌐 30 дней, 16 публичных групп. Сколько постов запросить?', brightDataOptions(scope));
  });

  handler.callbackQuery(/^bd:p:(top3|all):(100|500|1000)$/, async (ctx) => {
    if (!isAdmin(ctx)) { await ctx.answerCallbackQuery({ text: '⛔ Только администратор', show_alert: true }); return; }
    const scope = ctx.match[1] as BrightDataScope;
    const plan = buildBrightDataPlan(scope, Number(ctx.match[2]));
    await brightDataReply(ctx,
      `📋 <b>Bright Data — подтвердить платный запуск?</b>\n\n` +
      `📅 ${plan.startDate} — ${plan.endDate} (Камбоджа)\n` +
      `Групп: ${plan.groupCount}; запросов: до ${plan.maxRequests}\n` +
      `Постов: до ${plan.budget} (предел на группу ${plan.perGroupLimit}).\n\n` +
      '⚠️ Bright Data + AI расходуют лимиты/деньги. Точная цена и баланс неизвестны. ' +
      'Уникальных объявлений может быть меньше; 6 приватных и 1 неопределённая группа исключены.',
      new InlineKeyboard().text('✅ Запустить за деньги', `bd:go:${scope}:${plan.budget}:${plan.endDate}`)
        .row().text('◀️ Назад', `bd:scope:${scope}`));
  });

  handler.callbackQuery(/^bd:go:(top3|all):(100|500|1000):(\d{4}-\d{2}-\d{2})$/, async (ctx) => {
    if (!isAdmin(ctx)) { await ctx.answerCallbackQuery({ text: '⛔ Только администратор', show_alert: true }); return; }
    const scope = ctx.match[1] as BrightDataScope;
    const plan = buildBrightDataPlan(scope, Number(ctx.match[2]));
    if (plan.endDate !== ctx.match[3]) {
      await brightDataReply(ctx, 'День изменился. Открой свежий предпросмотр перед платным запуском.', brightDataMenu());
      return;
    }
    const messageId = ctx.callbackQuery.message?.message_id;
    if (!messageId || !ctx.chat || !ctx.from) { await ctx.answerCallbackQuery({ text: 'Не удалось определить запрос', show_alert: true }); return; }
    const store = new BrightDataJobStore();
    try {
      const job = store.enqueue(plan, ctx.from.id, ctx.chat.id, `${ctx.chat.id}:${messageId}`);
      await brightDataReply(ctx, `✅ Задача поставлена в очередь VPS.\n` +
        `Период: ${job.startDate} — ${job.endDate}. Лимит: ${job.budget}.\n` +
        'После сбора автоматически выполнятся AI, нормализация, дедупликация и canonical ingest.',
        new InlineKeyboard().text('📊 Статус', 'bd:status').row().text('◀️ Меню', 'bd:open'));
    } catch (error) {
      await brightDataReply(ctx, `⚠️ ${safeHtml(error instanceof Error ? error.message : String(error))}`, brightDataMenu());
    } finally { store.close(); }
  });

  handler.callbackQuery('bd:status', async (ctx) => {
    if (!isAdmin(ctx)) { await ctx.answerCallbackQuery({ text: '⛔ Только администратор', show_alert: true }); return; }
    const { text, keyboard } = brightDataStatus();
    await brightDataReply(ctx, text, keyboard);
  });

  handler.callbackQuery(/^bd:review:([0-9a-f-]{36})$/, async (ctx) => {
    if (!isAdmin(ctx)) { await ctx.answerCallbackQuery({ text: '⛔ Только администратор', show_alert: true }); return; }
    const store = new BrightDataJobStore();
    try {
      const job = store.get(ctx.match[1]);
      if (!job || job.status !== 'needs_review') {
        await brightDataReply(ctx, 'Задание уже изменилось. Обнови статус.', brightDataMenu());
        return;
      }
      await brightDataReply(ctx,
        `⚠️ <b>Закрыть проверку задания?</b>\n\nЗадача: <code>${safeHtml(job.runId)}</code>\n` +
        `Причина: ${safeHtml((job.error ?? 'не указана').slice(0, 350))}\n\n` +
        'Закрывай только после проверки результатов. Исходный запуск останется с ошибкой; пропущенные данные автоматически не восстановятся. ' +
        'Блокировка снимется, и расписание снова сможет запускать платные сборы. Незавершённые запросы провайдера не позволят закрыть проверку.',
        new InlineKeyboard().text('Подтверждаю: проверено', `bd:review-confirm:${job.id}`)
          .row().text('◀️ Отмена', 'bd:status'));
    } finally { store.close(); }
  });

  handler.callbackQuery(/^bd:review-confirm:([0-9a-f-]{36})$/, async (ctx) => {
    if (!isAdmin(ctx)) { await ctx.answerCallbackQuery({ text: '⛔ Только администратор', show_alert: true }); return; }
    const store = new BrightDataJobStore();
    try {
      store.closeReviewed(ctx.match[1], `admin ${ctx.from?.id ?? 'unknown'} confirmed review via Telegram`);
      await brightDataReply(ctx, '✅ Проверка закрыта. Старый запуск сохранён как неуспешный; блокировка новых заданий снята.', brightDataMenu());
    } catch (error) {
      await brightDataReply(ctx, `⚠️ Не удалось закрыть проверку: ${safeHtml(error instanceof Error ? error.message : String(error))}`, brightDataMenu());
    } finally { store.close(); }
  });

  handler.callbackQuery('bd:cancel', async (ctx) => {
    if (!isAdmin(ctx)) { await ctx.answerCallbackQuery({ text: '⛔ Только администратор', show_alert: true }); return; }
    const store = new BrightDataJobStore();
    try { const job = store.latest(); if (job) store.requestCancel(job.id); }
    finally { store.close(); }
    const { text, keyboard } = brightDataStatus();
    await brightDataReply(ctx, text, keyboard);
  });

  // ─── Admin Dashboard ─────────────────────────────────────────────────────────

  const DASHBOARD_TEXT =
    '👑 <b>Админ-меню Homeasy</b>\n\n' +
    'Сбор Facebook, статистика, резервная копия и служебные команды — ниже. ' +
    'Меню доступно только в личном чате администратора.';

  handler.command('admin', async (ctx) => {
    if (!isAdmin(ctx)) {
      await ctx.reply('⛔ This command is for admins only.');
      return;
    }
    await ctx.reply(DASHBOARD_TEXT, {
      parse_mode: 'HTML',
      reply_markup: adminMenuKeyboard(),
    });
  });

  handler.callbackQuery(['admin:menu', 'cb:admin:menu'], async (ctx) => {
    if (!isAdmin(ctx)) {
      await ctx.answerCallbackQuery({ text: '⛔ Admins only', show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery();
    try {
      await ctx.editMessageText(DASHBOARD_TEXT, {
        parse_mode: 'HTML',
        reply_markup: adminMenuKeyboard(),
      });
    } catch {
      await ctx.reply(DASHBOARD_TEXT, {
        parse_mode: 'HTML',
        reply_markup: adminMenuKeyboard(),
      });
    }
  });

  // ─── Scraper Toggle ────────────────────────────────────────────────────────
  
  handler.command('scraper', async (ctx) => {
    if (!isAdmin(ctx)) {
      await ctx.reply('⛔ This command is for admins only.');
      return;
    }

    const args = ctx.message?.text?.split(' ').slice(1) ?? [];
    if (args.length === 0) {
      const settings = getScraperSettings();
      await ctx.reply(`<b>Server FB Scraper is currently:</b> ${settings.facebookEnabled ? '✅ ENABLED' : '❌ DISABLED'}\n\nUse <code>/scraper off</code> to disable it, or <code>/scraper on</code> to enable it.`, { parse_mode: 'HTML' });
      return;
    }

    const command = args[0].toLowerCase();
    if (command === 'on' || command === 'enable') {
      saveScraperSettings({ facebookEnabled: true });
      await ctx.reply('✅ Server FB Scraper has been <b>ENABLED</b>.', { parse_mode: 'HTML' });
    } else if (command === 'off' || command === 'disable') {
      saveScraperSettings({ facebookEnabled: false });
      await ctx.reply('❌ Server FB Scraper has been <b>DISABLED</b>.\n\nYou can now run <code>npm run scrape:fb</code> locally if the Facebook session is ready.', { parse_mode: 'HTML' });
    } else {
      await ctx.reply('Unknown command. Use <code>/scraper on</code> or <code>/scraper off</code>.', { parse_mode: 'HTML' });
    }
  });

  // ─── /ingest_json & Ingest Guide ─────────────────────────────────────────────

  const INGEST_GUIDE_TEXT =
    '📤 <b>Ingest JSON — Usage Guide</b>\n\n' +
    '<b>1. Single listing (inline):</b>\n' +
    '<code>/ingest_json {"title":"2BR in BKK1","price":800,"type":"rent","location":"BKK1","city":"phnom_penh"}</code>\n\n' +
    '<b>2. Bulk import (reply to JSON array):</b>\n' +
    'Send a message containing a JSON array of listings, then reply to it with <code>/ingest_json</code>.';

  handler.command('ingest_json', async (ctx) => {
    if (!isAdmin(ctx)) {
      await ctx.reply('⛔ This command is for admins only.');
      return;
    }

    const msg = ctx.message;
    if (!msg) return;

    let jsonText: string | undefined;

    if (msg.reply_to_message?.text) {
      jsonText = msg.reply_to_message.text;
    } else {
      const inlineText = msg.text?.replace(/^\/ingest_json\s*/i, '').trim();
      jsonText = inlineText && inlineText.length > 0 ? inlineText : undefined;
    }

    if (!jsonText) {
      await ctx.reply(INGEST_GUIDE_TEXT, {
        parse_mode: 'HTML',
        reply_markup: adminBackKeyboard(),
      });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      await ctx.reply('❌ <b>Invalid JSON</b> — please check your payload and try again.', {
        parse_mode: 'HTML',
        reply_markup: adminBackKeyboard(),
      });
      return;
    }

    const processingMsg = await ctx.reply('⏳ Processing...');

    try {
      if (Array.isArray(parsed)) {
        const result = await container.ingestionService.bulkIngest(parsed);
        await ctx.api.editMessageText(
          processingMsg.chat.id,
          processingMsg.message_id,
          `✅ <b>Bulk Ingest Complete</b>\n\n` +
            `📊 Total:      <b>${result.total}</b>\n` +
            `✅ Inserted:   <b>${result.inserted}</b>\n` +
            `🔁 Duplicates: <b>${result.duplicates}</b>\n` +
            `❌ Errors:     <b>${result.errors}</b>`,
          { parse_mode: 'HTML', reply_markup: adminBackKeyboard() },
        );
      } else {
        const result = await container.ingestionService.ingestRawListing(parsed);

        let reply: string;
        if (result.status === 'inserted') {
          reply = `✅ Listing inserted (ID: <b>${result.propertyId}</b>)\nHash: <code>${result.hash?.slice(0, 16)}…</code>`;
        } else if (result.status === 'duplicate') {
          reply = `🔁 <b>Duplicate</b> — this listing is already in the database.\nHash: <code>${result.hash?.slice(0, 16)}…</code>`;
        } else {
          reply = `❌ <b>Error:</b> ${result.error}`;
        }

        await ctx.api.editMessageText(processingMsg.chat.id, processingMsg.message_id, reply, {
          parse_mode: 'HTML',
          reply_markup: adminBackKeyboard(),
        });
      }
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      await ctx.api.editMessageText(
        processingMsg.chat.id,
        processingMsg.message_id,
        `❌ <b>Ingest failed:</b> ${errorMsg}`,
        { parse_mode: 'HTML', reply_markup: adminBackKeyboard() },
      );
    }
  });

  handler.callbackQuery(['admin:ingest_help', 'cb:admin:ingest_help'], async (ctx) => {
    if (!isAdmin(ctx)) {
      await ctx.answerCallbackQuery({ text: '⛔ Admins only', show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(INGEST_GUIDE_TEXT, {
      parse_mode: 'HTML',
      reply_markup: adminBackKeyboard(),
    });
  });

  handler.callbackQuery('cb:admin:scraper_help', async (ctx) => {
    if (!isAdmin(ctx)) { await ctx.answerCallbackQuery({ text: '⛔ Только администратор', show_alert: true }); return; }
    await ctx.answerCallbackQuery();
    await ctx.editMessageText('🕰 <b>Старый сборщик</b>\n\n' +
      '<code>/scraper</code> показывает его старую настройку; <code>/scraper on</code> и <code>/scraper off</code> её меняют. ' +
      'Этот механизм не управляет текущим сбором Bright Data. Для Facebook используй раздел «сбор и статус».',
    { parse_mode: 'HTML', reply_markup: adminBackKeyboard() });
  });

  handler.callbackQuery('cb:admin:broadcast_help', async (ctx) => {
    if (!isAdmin(ctx)) { await ctx.answerCallbackQuery({ text: '⛔ Только администратор', show_alert: true }); return; }
    await ctx.answerCallbackQuery();
    await ctx.editMessageText('📣 <b>Рассылка</b>\n\n<code>/broadcast текст</code> показывает только предпросмотр. Рассылка пользователям пока не реализована.',
    { parse_mode: 'HTML', reply_markup: adminBackKeyboard() });
  });

  // ─── /stats & Metrics ─────────────────────────────────────────────────────────

  async function getStatsMessage(): Promise<string> {
    const [users, properties, filters] = [
      container.usersRepo.getUserCount(),
      container.propertiesRepo.getPropertyCount(),
      container.filtersRepo.getFilterCount(),
    ];

    const analytics24h = container.analyticsRepo.getSummary(24);
    const metrics24h = container.metricsRepo.getSummaryByHours('all', 24);
    const metricsAllTime = container.metricsRepo.getAllTimeSummary();
    const canonicalActive = (container.db.prepare("SELECT COUNT(*) AS n FROM canonical_listings WHERE status='active'").get() as { n: number }).n;

    return (
      `📊 <b>HomEasy Comprehensive Statistics</b>\n\n` +
      `👥 <b>Users & Database:</b>\n` +
      `  • Total Registered: <b>${users}</b>\n` +
      `  • Active Users (24h): <b>${analytics24h.activeUsers}</b>\n` +
      `  • Total Events (24h): <b>${analytics24h.totalEvents}</b>\n` +
      `  • Active canonical listings: <b>${canonicalActive}</b>\n` +
      `  • Legacy properties: <b>${properties}</b>\n` +
      `  • Active Alerts: <b>${filters}</b>\n\n` +
      `🔄 <b>Legacy scraper activity (24h):</b>\n` +
      `  • Runs completed: <b>${metrics24h.runsCount}</b>\n` +
      `  • Total Scraped: <b>${metrics24h.totalScraped}</b>\n` +
      `  • New Inserted: <b>+${metrics24h.inserted}</b>\n` +
      `  • Duplicates: <b>${metrics24h.duplicates}</b>\n` +
      `  • Errors: <b>${metrics24h.errors}</b>\n\n` +
      `📚 <b>Legacy scraper totals:</b>\n` +
      `  • Runs: <b>${metricsAllTime.runsCount}</b>\n` +
      `  • Total Scraped: <b>${metricsAllTime.totalScraped.toLocaleString()}</b>\n` +
      `  • New Inserted: <b>+${metricsAllTime.inserted.toLocaleString()}</b>\n` +
      `  • Duplicates: <b>${metricsAllTime.duplicates.toLocaleString()}</b>`
    );
  }

  handler.command('stats', async (ctx) => {
    if (!isAdmin(ctx)) {
      await ctx.reply('⛔ This command is for admins only.');
      return;
    }
    const text = await getStatsMessage();
    await ctx.reply(text, {
      parse_mode: 'HTML',
      reply_markup: adminBackKeyboard(),
    });
  });

  handler.callbackQuery(['admin:stats', 'cb:admin:stats'], async (ctx) => {
    if (!isAdmin(ctx)) {
      await ctx.answerCallbackQuery({ text: '⛔ Admins only', show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery();
    const text = await getStatsMessage();
    await ctx.editMessageText(text, {
      parse_mode: 'HTML',
      reply_markup: adminBackKeyboard(),
    });
  });

  // ─── /backup ──────────────────────────────────────────────────────────────────

  async function executeBackup(ctx: MyContext, initialMessage?: { chat: { id: number }; message_id: number }) {
    const result = createDatabaseBackup();

    if (result.success) {
      const sizeKb = Math.round((result.sizeBytes ?? 0) / 1024);
      const text =
        `📦 <b>Database Backup Complete</b>\n\n` +
        `📁 <b>File:</b> <code>${result.filename}</code>\n` +
        `⚖️ <b>Size:</b> <b>${sizeKb} KB</b>\n` +
        `📚 <b>Retained Snapshots:</b> <b>${result.retainedCount}</b> (pruned ${result.prunedCount})`;

      if (initialMessage) {
        await ctx.api.editMessageText(initialMessage.chat.id, initialMessage.message_id, text, {
          parse_mode: 'HTML',
          reply_markup: adminBackKeyboard(),
        });
      } else {
        await ctx.reply(text, {
          parse_mode: 'HTML',
          reply_markup: adminBackKeyboard(),
        });
      }
    } else {
      const text = `❌ <b>Backup Failed:</b> ${result.error}`;
      if (initialMessage) {
        await ctx.api.editMessageText(initialMessage.chat.id, initialMessage.message_id, text, {
          parse_mode: 'HTML',
          reply_markup: adminBackKeyboard(),
        });
      } else {
        await ctx.reply(text, {
          parse_mode: 'HTML',
          reply_markup: adminBackKeyboard(),
        });
      }
    }
  }

  handler.command('backup', async (ctx) => {
    if (!isAdmin(ctx)) {
      await ctx.reply('⛔ This command is for admins only.');
      return;
    }

    const waitMsg = await ctx.reply('⏳ Creating database backup snapshot...');
    await executeBackup(ctx, waitMsg);
  });

  handler.callbackQuery(['admin:backup', 'cb:admin:backup'], async (ctx) => {
    if (!isAdmin(ctx)) {
      await ctx.answerCallbackQuery({ text: '⛔ Admins only', show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery();
    const waitMsg = await ctx.reply('⏳ Creating database backup snapshot...');
    await executeBackup(ctx, waitMsg);
  });

  // ─── /enrich ──────────────────────────────────────────────────────────────────

  async function executeEnrichment(ctx: MyContext, waitMsg: { chat: { id: number }; message_id: number }) {
    // Safety backup before any enrichment mutation
    const backupResult = createDatabaseBackup();
    if (!backupResult.success) {
      await ctx.api.editMessageText(
        waitMsg.chat.id,
        waitMsg.message_id,
        `🚨 <b>Enrichment Aborted:</b> Safety backup failed (${backupResult.error}). No changes were made.`,
        { parse_mode: 'HTML', reply_markup: adminBackKeyboard() },
      );
      return;
    }

    await ctx.api.editMessageText(
      waitMsg.chat.id,
      waitMsg.message_id,
      `⏳ Step 2/2: Safety backup OK (${backupResult.filename}). Scanning & enriching properties...`,
      { parse_mode: 'HTML' },
    );

    try {
      const stats = runEnrichment();
      container.db.exec('PRAGMA optimize;');

      await ctx.api.editMessageText(
        waitMsg.chat.id,
        waitMsg.message_id,
        `✅ <b>Database Enrichment Complete</b>\n\n` +
          `📦 Total Scanned:       <b>${stats.totalScanned}</b>\n` +
          `✨ Total Enriched:      <b>${stats.totalUpdated}</b>\n` +
          `🚫 Spam / Land Culled:  <b>${stats.deactivatedSpam}</b>\n` +
          `🛏 Bedrooms Recovered:   <b>${stats.recoveredBedrooms}</b>\n` +
          `🚿 Bathrooms Recovered:  <b>${stats.recoveredBathrooms}</b>\n` +
          `📍 Sangkats Recovered:  <b>${stats.recoveredLocation}</b>\n` +
          `📞 Contacts Recovered:  <b>${stats.recoveredPhone + stats.recoveredTelegram}</b>\n` +
          `📅 Dates Backfilled:    <b>${stats.backfilledPostedAt}</b>\n\n` +
          `🛡️ <i>Safety backup snapshot saved.</i>`,
        { parse_mode: 'HTML', reply_markup: adminBackKeyboard() },
      );
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      await ctx.api.editMessageText(
        waitMsg.chat.id,
        waitMsg.message_id,
        `💥 <b>Enrichment Error:</b> ${errorMsg}`,
        { parse_mode: 'HTML', reply_markup: adminBackKeyboard() },
      );
    }
  }

  handler.command('enrich', async (ctx) => {
    if (!isAdmin(ctx)) {
      await ctx.reply('⛔ This command is for admins only.');
      return;
    }

    const waitMsg = await ctx.reply('⏳ Step 1/2: Creating safety backup before enrichment...');
    await executeEnrichment(ctx, waitMsg);
  });

  handler.callbackQuery(['admin:enrich', 'cb:admin:enrich'], async (ctx) => {
    if (!isAdmin(ctx)) {
      await ctx.answerCallbackQuery({ text: '⛔ Admins only', show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery();
    const waitMsg = await ctx.reply('⏳ Step 1/2: Creating safety backup before enrichment...');
    await executeEnrichment(ctx, waitMsg);
  });

  // ─── /broadcast (stub for future use) ────────────────────────────────────────
  handler.command('broadcast', async (ctx) => {
    if (!isAdmin(ctx)) {
      await ctx.reply('⛔ This command is for admins only.');
      return;
    }

    const text = ctx.message?.text?.replace(/^\/broadcast\s*/i, '').trim();
    if (!text) {
      await ctx.reply('Usage: /broadcast <message text>');
      return;
    }

    await ctx.reply(
      `📢 <b>Broadcast</b> is not yet implemented.\n\nMessage preview:\n<i>${safeHtml(text)}</i>`,
      { parse_mode: 'HTML', reply_markup: adminBackKeyboard() },
    );
  });

  handler.callbackQuery(/^cb:admin:review:(approve|reject):(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx)) {
      await ctx.answerCallbackQuery({ text: 'Admins only', show_alert: true });
      return;
    }

    const match = ctx.callbackQuery.data.match(/^cb:admin:review:(approve|reject):(\d+)$/);
    if (!match) return;
    const action = match[1];
    const propertyId = Number(match[2]);
    const updated = action === 'approve'
      ? container.propertiesRepo.approvePendingProperty(propertyId)
      : container.propertiesRepo.rejectPendingProperty(propertyId);

    await ctx.answerCallbackQuery({
      text: updated ? `Listing ${action}d` : 'Listing already reviewed or missing',
      show_alert: !updated,
    });
    if (!updated) {
      // Stale message — strip the buttons so it can't be tapped again.
      await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => {});
      return;
    }
    if (action === 'approve') {
      const property = container.propertiesRepo.getPropertyById(propertyId);
      if (property?.is_active === 1) {
        await container.matcherService.matchAndNotify(property).catch((err) => {
          console.error('Approved listing match error:', err);
        });
      }
    }
    await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => {});
    await ctx.reply(`${action === 'approve' ? 'Approved' : 'Rejected'} listing #${propertyId}.`);
  });

  return handler;
}
