import type { Page, Route } from 'playwright';
import { attachTrafficGuard, type TrafficGuardOptions } from '../src/modules/parser/traffic-guard';

async function exerciseGuard(options?: TrafficGuardOptions) {
  const register = jest.fn();
  await attachTrafficGuard({ route: register } as unknown as Page, options);
  const handler = register.mock.calls[0][1] as (route: Route) => Promise<void>;
  return async (type: string, url: string) => {
    const abort = jest.fn(async () => {});
    const proceed = jest.fn(async () => {});
    await handler({ request: () => ({ resourceType: () => type, url: () => url }),
      abort, continue: proceed } as unknown as Route);
    expect(abort.mock.calls.length + proceed.mock.calls.length).toBe(1);
    return abort.mock.calls.length ? 'blocked' : 'continued';
  };
}

describe('traffic guard decision observation', () => {
  const resource = 'https://example.test/resource';

  it('preserves the default filtering without an observer', async () => {
    const route = await exerciseGuard();
    expect(await route('image', resource)).toBe('blocked');
    expect(await route('stylesheet', resource)).toBe('blocked');
    expect(await route('font', resource)).toBe('blocked');
    expect(await route('xhr', resource)).toBe('continued');
  });

  it('observes overrides, tracking rules and extra patterns exactly once per decision', async () => {
    const onDecision = jest.fn();
    const route = await exerciseGuard({ allowImages: true, allowStylesheets: true,
      extraBlockedPatterns: ['custom-block'], onDecision });
    expect(await route('image', resource)).toBe('continued');
    expect(await route('stylesheet', resource)).toBe('continued');
    expect(await route('xhr', 'https://google-analytics.example.test/collect')).toBe('blocked');
    expect(await route('script', 'https://example.test/custom-block')).toBe('blocked');
    expect(onDecision.mock.calls).toEqual([['continued'], ['continued'], ['blocked'], ['blocked']]);
  });
});
