import { isPrivateBotAdmin } from '../src/modules/bot/admin-access';
import { USER_COMMANDS, ADMIN_COMMANDS, registerBotCommands } from '../src/modules/bot/commands';
import { adminMenuKeyboard } from '../src/modules/bot/keyboards/admin.keyboard';

test('admin access is limited to the configured owner in their private chat', () => {
  expect(isPrivateBotAdmin(11, { id: 11, type: 'private' }, [11])).toBe(true);
  expect(isPrivateBotAdmin(12, { id: 12, type: 'private' }, [11])).toBe(false);
  expect(isPrivateBotAdmin(11, { id: -100, type: 'supergroup' }, [11])).toBe(false);
  expect(isPrivateBotAdmin(11, { id: 12, type: 'private' }, [11])).toBe(false);
  expect(isPrivateBotAdmin(undefined, undefined, [11])).toBe(false);
});

test('admin menu exposes every implemented command or its guide', () => {
  const buttons = adminMenuKeyboard().inline_keyboard.flat().map(button => 'callback_data' in button ? button.callback_data : '');
  expect(buttons).toEqual(expect.arrayContaining([
    'bd:open', 'cb:admin:stats', 'cb:admin:backup', 'cb:admin:enrich',
    'cb:admin:ingest_help', 'cb:admin:scraper_help', 'cb:admin:broadcast_help',
  ]));
});

test('admin commands are registered only in the owner private chat scope', async () => {
  const setMyCommands = jest.fn().mockResolvedValue(true);
  const setChatMenuButton = jest.fn().mockResolvedValue(true);
  await registerBotCommands({ setMyCommands, setChatMenuButton } as never, [11]);
  expect(setMyCommands).toHaveBeenNthCalledWith(1, [...USER_COMMANDS]);
  expect(setMyCommands).toHaveBeenNthCalledWith(2, [...USER_COMMANDS, ...ADMIN_COMMANDS], { scope: { type: 'chat', chat_id: 11 } });
  expect(setChatMenuButton).toHaveBeenCalledWith({ chat_id: 11, menu_button: { type: 'commands' } });
  expect(USER_COMMANDS.some(({ command }) => command === 'admin')).toBe(false);
  expect(ADMIN_COMMANDS.map(({ command }) => command)).toEqual(expect.arrayContaining(['admin', 'brightdata', 'stats', 'backup', 'enrich', 'scraper', 'ingest_json', 'broadcast']));
});
