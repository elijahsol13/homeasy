jest.mock('dotenv', () => ({ config: jest.fn() }));

describe('weekly report environment', () => {
  const originalEnv = process.env;
  let exit: jest.SpyInstance;
  beforeEach(() => {
    process.env = { BOT_TOKEN: 'test-token', ADMIN_IDS: '11,22' };
    exit = jest.spyOn(process, 'exit').mockImplementation(() => { throw new Error('Invalid configuration'); });
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { process.env = originalEnv; jest.restoreAllMocks(); });

  function load() {
    let value!: typeof import('../src/config/env').env;
    jest.isolateModules(() => { value = require('../src/config/env').env; });
    return value;
  }

  test('disabled by default with no implicit admin recipient', () => {
    expect(load()).toMatchObject({ WEEKLY_SOURCE_REPORT_ENABLED: false });
    expect(load().WEEKLY_SOURCE_REPORT_RECIPIENT_ID).toBeUndefined();
    expect(exit).not.toHaveBeenCalled();
  });

  test('explicit opt-in with one valid recipient', () => {
    process.env.WEEKLY_SOURCE_REPORT_ENABLED = 'true';
    process.env.WEEKLY_SOURCE_REPORT_RECIPIENT_ID = '33';
    expect(load()).toMatchObject({ WEEKLY_SOURCE_REPORT_ENABLED: true, WEEKLY_SOURCE_REPORT_RECIPIENT_ID: 33 });
  });

  test.each([undefined, '', '11,22', '0', '-1', '1.5', '9007199254740992', '1e3'])(
    'enabled report rejects invalid recipient %s', recipient => {
      process.env.WEEKLY_SOURCE_REPORT_ENABLED = 'true';
      if (recipient !== undefined) process.env.WEEKLY_SOURCE_REPORT_RECIPIENT_ID = recipient;
      expect(load).toThrow('Invalid configuration');
      expect(exit).toHaveBeenCalledWith(1);
    },
  );

  test('discovery profile always defaults to disabled', () => {
    process.env.HOMEASY_CONFIG_PROFILE = 'discovery';
    process.env.WEEKLY_SOURCE_REPORT_ENABLED = 'true';
    process.env.WEEKLY_SOURCE_REPORT_RECIPIENT_ID = '33';
    expect(load().WEEKLY_SOURCE_REPORT_ENABLED).toBe(false);
  });
});
