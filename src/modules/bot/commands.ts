import type { Api } from 'grammy';
import type { BotCommand } from 'grammy/types';

/**
 * Commands registered globally via bot.api.setMyCommands().
 * Admin-only commands are registered separately for configured private chats.
 */
export const USER_COMMANDS: readonly BotCommand[] = [
  { command: 'start', description: 'Start HomEasy & open main menu' },
  { command: 'search', description: '🎙️ / ✍️ AI Voice & Text Search' },
  { command: 'menu', description: 'Open main menu & search options' },
  { command: 'app', description: '📱 Open interactive map & catalog' },
  { command: 'myfilters', description: 'View & manage your search alerts' },
  { command: 'favorites', description: 'View saved listings' },
  { command: 'help', description: '❓ How HomEasy works & command list' },
  { command: 'stop', description: 'Unsubscribe from all notifications' },
] as const;

export const ADMIN_COMMANDS: readonly BotCommand[] = [
  { command: 'admin', description: 'Админ-меню' },
  { command: 'brightdata', description: 'Сбор Facebook и его статус' },
  { command: 'stats', description: 'Статистика проекта' },
  { command: 'backup', description: 'Создать резервную копию' },
  { command: 'enrich', description: 'Обработать старую базу' },
  { command: 'scraper', description: 'Настройки старого сборщика' },
  { command: 'ingest_json', description: 'Импорт JSON: справка и запуск' },
  { command: 'broadcast', description: 'Рассылка: только предпросмотр' },
] as const;

export async function registerBotCommands(api: Pick<Api, 'setMyCommands' | 'setChatMenuButton'>, adminIds: readonly number[]): Promise<void> {
  await api.setMyCommands([...USER_COMMANDS]);
  for (const id of new Set(adminIds)) {
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    try {
      await api.setMyCommands([...USER_COMMANDS, ...ADMIN_COMMANDS], { scope: { type: 'chat', chat_id: id } });
      await api.setChatMenuButton({ chat_id: id, menu_button: { type: 'commands' } });
      console.log('✅ Private admin command menu configured');
    } catch (error) {
      console.warn('Could not register private admin commands:', error instanceof Error ? error.message : String(error));
    }
  }
}
