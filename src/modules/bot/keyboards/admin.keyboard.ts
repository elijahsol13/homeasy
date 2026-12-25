import { InlineKeyboard } from 'grammy';

/**
 * Interactive Admin Control Panel Keyboard
 */
export function adminMenuKeyboard(): InlineKeyboard {
  const kb = new InlineKeyboard();
  kb.text('📥 Facebook: сбор и статус', 'bd:open').row();
  kb.text('📊 Статистика', 'cb:admin:stats').text('📦 Резервная копия', 'cb:admin:backup').row();
  kb.text('✨ Обработка старой базы', 'cb:admin:enrich').row();
  kb.text('📄 Импорт JSON: инструкция', 'cb:admin:ingest_help').row();
  kb.text('🕰 Старый сборщик: справка', 'cb:admin:scraper_help').row();
  kb.text('📣 Рассылка: справка', 'cb:admin:broadcast_help').row();
  kb.text('◀️ Главное меню', 'cb:menu:main');
  return kb;
}

/**
 * Return to Admin Menu Keyboard
 */
export function adminBackKeyboard(): InlineKeyboard {
  return new InlineKeyboard().text('◀️ Админ-меню', 'cb:admin:menu');
}

