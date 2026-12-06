import { AiRouter, resetAiRouterLimits } from '../src/modules/ai/router';
import { createAiRouter, createBenchmarkAiRouter, getBenchmarkModelLimits, GEMINI_FREE_MODELS, GEMINI_PROJECT_LIMITS } from '../src/modules/ai/cascade';
import { env } from '../src/config/env';
import { nextPacificMidnight } from '../src/modules/ai/quota-clock';
import { AiUnavailableError, ProviderError, type AiProvider, type AiRunMetric } from '../src/modules/ai/types';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryAiQuotaStore, SqliteAiQuotaStore } from '../src/modules/ai/quota-store';
import { GeminiProvider } from '../src/modules/ai/gemini.provider';
import { GroqProvider } from '../src/modules/ai/groq.provider';

function provider(name: string, calls: string[], fail = false): AiProvider {
  return {
    name,
    isAvailable: () => true,
    async generateJson<T>({ model }: { model?: string }) {
      calls.push(`${name}:${model}`);
      const metric: AiRunMetric = {
        provider: name, model: model ?? '', startedAt: new Date().toISOString(),
        latencyMs: 1, success: !fail, schemaValid: !fail, inputTokens: 2, outputTokens: 2,
      };
      if (fail) throw new ProviderError('429 quota', metric, 86_400_000);
      return { data: { ok: true } as T, metric };
    },
  };
}

describe('AI cascade quota isolation', () => {
  beforeEach(() => resetAiRouterLimits());
  afterEach(() => jest.restoreAllMocks());

  test.each(['valid', 'invalid', 'provider error'] as const)(
    'records %s inference once and stops fallback when quota reconciliation fails', async (outcome) => {
      const calls: string[] = [];
      const quotaStore = new MemoryAiQuotaStore();
      const update = quotaStore.update.bind(quotaStore);
      const updateSpy = jest.spyOn(quotaStore, 'update').mockImplementation((key, change) => {
        if (calls.length) throw new Error('quota storage unavailable');
        return update(key, change);
      });
      const router = new AiRouter({ quotaStore, waitForQuota: false, routes: [
        { provider: provider('first', calls, outcome === 'provider error'), model: 'a' },
        { provider: provider('second', calls), model: 'b' },
      ] });
      const onAttempt = jest.fn();
      const inference = router.generateJson({ systemPrompt: 'a', userPrompt: 'b',
        validate: () => outcome !== 'invalid' || 'missing field', onAttempt });
      if (outcome === 'valid') {
        await expect(inference).resolves.toMatchObject({ data: { ok: true } });
      } else {
        await expect(inference).rejects.toBeInstanceOf(AiUnavailableError);
      }
      expect(calls).toEqual(['first:a']);
      expect(updateSpy).toHaveBeenCalledTimes(2);
      expect(onAttempt).toHaveBeenCalledTimes(1);
      expect(onAttempt).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'first', success: outcome !== 'provider error', schemaValid: outcome === 'valid', attemptIndex: 0,
      }));
      expect(onAttempt.mock.calls[0][0].failureReason).toBe(outcome === 'invalid' ? 'missing field' : undefined);
    },
  );

  test('does not report a provider attempt when its daily quota prevents inference', async () => {
    const calls: string[] = [];
    const router = new AiRouter({ waitForQuota: false, routes: [
      { provider: provider('gemini', calls), model: 'lite', limits: { rpd: 1 } },
    ] });
    const onAttempt = jest.fn();
    await router.generateJson({ systemPrompt: 'a', userPrompt: 'b', onAttempt });
    expect(onAttempt).toHaveBeenCalledTimes(1);
    onAttempt.mockClear();
    await expect(router.generateJson({ systemPrompt: 'a', userPrompt: 'b', onAttempt })).rejects.toThrow('configured limits');
    expect(onAttempt).not.toHaveBeenCalled();
    expect(calls).toEqual(['gemini:lite']);
  });

  test('retry deadline combines a failed route cooldown with its exhausted daily budget', async () => {
    const calls: string[] = [];
    const now = Date.parse('2026-10-07T04:00:00Z');
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const failed = provider('gemini', calls, true);
    jest.spyOn(failed, 'generateJson').mockImplementation(async () => {
      calls.push('gemini:a');
      throw new ProviderError('503 unavailable', { provider: 'gemini', model: 'a', startedAt: new Date(now).toISOString(),
        latencyMs: 1, success: false, schemaValid: false }, 65_000);
    });
    const router = new AiRouter({ waitForQuota: false, routes: [
      { provider: failed, model: 'a', limits: { rpd: 1 } },
    ] });
    await expect(router.generateJson({ systemPrompt: 'a', userPrompt: 'b' })).rejects.toMatchObject({ retryAt: nextPacificMidnight(now) });
    expect(calls).toEqual(['gemini:a']);
  });

  test('retry deadline uses an eligible failed route even when another route is exhausted for the day', async () => {
    const calls: string[] = [];
    const now = Date.parse('2026-10-07T04:00:00Z');
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const router = new AiRouter({ waitForQuota: false, routes: [
      { provider: provider('gemini', calls), model: 'a', limits: { rpd: 1 } },
      { provider: provider('groq', calls), model: 'b' },
    ] });
    await router.generateJson({ systemPrompt: 'a', userPrompt: 'b', model: 'a' });
    await expect(router.generateJson({ systemPrompt: 'a', userPrompt: 'b', validate: () => false }))
      .rejects.toMatchObject({ retryAt: now + 300_000 });
    expect(calls).toEqual(['gemini:a', 'groq:b']);
  });

  test('an attempt observer exception does not trigger fallback or discard valid inference', async () => {
    const calls: string[] = [];
    const router = new AiRouter({ waitForQuota: false, routes: [
      { provider: provider('gemini', calls), model: 'lite' },
      { provider: provider('groq', calls), model: 'fallback' },
    ] });
    const onAttempt = jest.fn(() => { throw new Error('telemetry failure'); });
    const result = await router.generateJson({ systemPrompt: 'a', userPrompt: 'b', onAttempt });
    expect(result.data).toEqual({ ok: true });
    expect(calls).toEqual(['gemini:lite']);
    expect(onAttempt).toHaveBeenCalledTimes(1);
  });

  test('reports each actual attempt including validation failure and fallback with one call identity', async () => {
    const calls: string[] = [];
    const router = new AiRouter({ waitForQuota: false, routes: [
      { provider: provider('first', calls, true), model: 'a' },
      { provider: provider('second', calls), model: 'b' },
      { provider: provider('third', calls), model: 'c' },
    ] });
    const onAttempt = jest.fn();
    const prompt = { systemPrompt: 'a', userPrompt: 'b', validate: () => calls.length === 3, onAttempt };
    await router.generateJson(prompt);
    const attempts = onAttempt.mock.calls.map(([attempt]) => attempt);
    expect(attempts).toEqual([
      expect.objectContaining({ provider: 'first', success: false, schemaValid: false, fallbackDepth: 0, attemptIndex: 0 }),
      expect.objectContaining({ provider: 'second', schemaValid: false, fallbackDepth: 1, attemptIndex: 1 }),
      expect.objectContaining({ provider: 'third', success: true, schemaValid: true, fallbackDepth: 2, attemptIndex: 2 }),
    ]);
    expect(attempts[0].callId).toEqual(expect.any(String));
    expect(new Set(attempts.map((attempt) => attempt.callId)).size).toBe(1);
  });

  test('reports failed provider attempts even when inference returns no result', async () => {
    const calls: string[] = [];
    const router = new AiRouter({ waitForQuota: false, routes: [
      { provider: provider('first', calls, true), model: 'a' },
      { provider: provider('second', calls, true), model: 'b' },
    ] });
    const onAttempt = jest.fn();
    await expect(router.generateJson({ systemPrompt: 'a', userPrompt: 'b', onAttempt } as Parameters<AiRouter['generateJson']>[0])).rejects.toThrow('All AI models failed');
    expect(onAttempt.mock.calls.map(([attempt]) => attempt)).toEqual([
      expect.objectContaining({ provider: 'first', success: false, attemptIndex: 0 }),
      expect.objectContaining({ provider: 'second', success: false, attemptIndex: 1 }),
    ]);
  });

  test('confirmed Free Groq leads listing extraction with OSS120 as third route; search stays Gemini-only', async () => {
    const previous = { role: env.HOMEASY_DEPLOYMENT_ROLE, groq: env.AI_GROQ_FREE_TIER_CONFIRMED };
    const calls: string[] = [];
    try {
      env.HOMEASY_DEPLOYMENT_ROLE = 'vps';
      jest.spyOn(GroqProvider.prototype, 'isAvailable').mockReturnValue(true);
      jest.spyOn(GeminiProvider.prototype, 'isAvailable').mockReturnValue(true);
      jest.spyOn(GroqProvider.prototype, 'generateJson').mockImplementation(provider('groq', calls).generateJson);
      jest.spyOn(GeminiProvider.prototype, 'generateJson').mockImplementation(provider('gemini', calls).generateJson);
      const prompt = { systemPrompt: 'a', userPrompt: 'b', validate: () => calls.length === 3 };
      env.AI_GROQ_FREE_TIER_CONFIRMED = true;
      await createAiRouter().generateJson(prompt);
      expect(calls).toEqual(['groq:qwen/qwen3.8-27b', 'gemini:gemini-3.5-flash-lite', 'groq:openai/gpt-oss-120b']);
      calls.length = 0;
      resetAiRouterLimits();
      await createAiRouter(undefined, true).generateJson({ ...prompt, validate: () => true });
      expect(calls).toEqual(['gemini:gemini-3.5-flash-lite']);
      calls.length = 0;
      resetAiRouterLimits();
      env.AI_GROQ_FREE_TIER_CONFIRMED = false;
      await createAiRouter().generateJson({ ...prompt, validate: () => calls.length === 4 });
      expect(calls).toEqual(GEMINI_FREE_MODELS.map((model) => `gemini:${model}`));
    } finally {
      env.HOMEASY_DEPLOYMENT_ROLE = previous.role;
      env.AI_GROQ_FREE_TIER_CONFIRMED = previous.groq;
    }
  });

  test('Groq requests use low reasoning only for GPT-OSS', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), { status: 200 }));
    const groq = new GroqProvider('test-key');
    const prompt = { systemPrompt: 'a', userPrompt: 'b', maxOutputTokens: 800 };
    await groq.generateJson({ ...prompt, model: 'openai/gpt-oss-120b' });
    await groq.generateJson({ ...prompt, model: 'qwen/qwen3.8-27b' });
    const oss = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    const qwen = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(oss).toMatchObject({ reasoning_effort: 'low', include_reasoning: false, max_completion_tokens: 800 });
    expect(qwen).not.toHaveProperty('reasoning_effort');
    expect(qwen).not.toHaveProperty('include_reasoning');
  });

  test('Gemini RPD resumes at Pacific midnight instead of waiting a rolling 24 hours', async () => {
    let now = Date.parse('2026-10-07T06:59:00Z'); // Oct 6, 23:59 PDT
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    expect(nextPacificMidnight(now)).toBe(Date.parse('2026-10-07T07:00:00Z'));
    const calls: string[] = [];
    const router = new AiRouter({ routes: [
      { provider: provider('gemini', calls), model: 'lite', limits: { rpd: 1 } },
    ] });
    await router.generateJson({ systemPrompt: 'a', userPrompt: 'b' });
    now = Date.parse('2026-10-07T07:01:00Z');
    await router.generateJson({ systemPrompt: 'a', userPrompt: 'b' });
    expect(calls).toEqual(['gemini:lite', 'gemini:lite']);
  });

  test('uses the supplied AI Studio limits for each Gemini model', () => {
    for (const model of ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'] as const) {
      expect(GEMINI_PROJECT_LIMITS[model]).toMatchObject({ rpm: 15, inputTpm: 250_000, rpd: 500 });
    }
    for (const model of ['gemini-3.8-flash', 'gemini-3.6-flash'] as const) {
      expect(GEMINI_PROJECT_LIMITS[model]).toMatchObject({ rpm: 5, inputTpm: 250_000, rpd: 20 });
    }
    // Google routes these aliases to newer models. They must not receive independent quota budgets.
    expect(GEMINI_FREE_MODELS).not.toContain('gemini-3.7-flash');
    expect(GEMINI_FREE_MODELS).not.toContain('gemini-3.5-flash');
  });

  test('benchmark shares capped free plan limits, including smaller configured overrides', () => {
    const previous = process.env.AI_MODEL_LIMITS_JSON;
    try {
      process.env.AI_MODEL_LIMITS_JSON = JSON.stringify({ 'groq:openai/gpt-oss-20b': { rpm: 3, tpm: 9000 } });
      expect(getBenchmarkModelLimits('openai/gpt-oss-20b')).toMatchObject({ rpm: 3, tpm: 6400, rpd: 800, tpd: 160000, outputTpm: 800 });
      expect(getBenchmarkModelLimits('gemma-4-31b-it')).toMatchObject({ rpm: 24, inputTpm: 12800, rpd: 11520 });
    } finally {
      if (previous === undefined) delete process.env.AI_MODEL_LIMITS_JSON;
      else process.env.AI_MODEL_LIMITS_JSON = previous;
    }
  });

  test('remote collector cannot spend AI quota and unconfirmed Groq plan cannot run a benchmark', async () => {
    const previous = { role: env.HOMEASY_DEPLOYMENT_ROLE, fb: env.FB_INGEST_URL, k24: env.K24_INGEST_URL, groq: env.AI_GROQ_FREE_TIER_CONFIRMED };
    try {
      env.HOMEASY_DEPLOYMENT_ROLE = undefined;
      env.FB_INGEST_URL = 'https://example.com/api/ingest';
      await expect(createAiRouter().generateJson({ systemPrompt: 'a', userPrompt: 'b' })).rejects.toThrow('AI inference is unavailable on this host');
      expect(() => createBenchmarkAiRouter('gemini-3.5-flash-lite')).toThrow('inference host');
      env.HOMEASY_DEPLOYMENT_ROLE = 'vps';
      env.AI_GROQ_FREE_TIER_CONFIRMED = false;
      expect(() => createBenchmarkAiRouter('openai/gpt-oss-20b')).toThrow('Free plan must be verified');
    } finally {
      env.HOMEASY_DEPLOYMENT_ROLE = previous.role;
      env.FB_INGEST_URL = previous.fb;
      env.K24_INGEST_URL = previous.k24;
      env.AI_GROQ_FREE_TIER_CONFIRMED = previous.groq;
    }
  });

  test('Gemini input TPM does not charge reserved output tokens', async () => {
    const calls: string[] = [];
    const router = new AiRouter({ routes: [
      { provider: provider('gemini', calls), model: 'lite', limits: { inputTpm: 2, maxOutputTokens: 100 } },
      { provider: provider('cloudflare', calls), model: 'llama' },
    ] });
    const result = await router.generateJson({ systemPrompt: 'a', userPrompt: 'b' });
    expect(result.model).toBe('lite');
  });

  test('known Groq models fail closed on oversized input when tokenizer assets are absent', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'homeasy-no-tokenizers-'));
    const previous = process.env.AI_TOKENIZER_DIR;
    const calls: string[] = [];
    try {
      process.env.AI_TOKENIZER_DIR = directory;
      const router = new AiRouter({ waitForQuota: false, routes: [
        { provider: provider('groq', calls), model: 'qwen/qwen3.8-27b', limits: { tpm: 6400, maxOutputTokens: 800 } },
        { provider: provider('gemini', calls), model: 'lite' },
      ] });
      const result = await router.generateJson({ systemPrompt: 'a'.repeat(8000), userPrompt: 'b' });
      expect(result.model).toBe('lite');
      expect(calls).toEqual(['gemini:lite']);
    } finally {
      if (previous === undefined) delete process.env.AI_TOKENIZER_DIR;
      else process.env.AI_TOKENIZER_DIR = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('one model reaching RPD does not block another model from the same provider', async () => {
    const calls: string[] = [];
    const gemini = provider('gemini', calls);
    const router = new AiRouter({ routes: [
      { provider: gemini, model: 'lite', limits: { rpd: 1, maxOutputTokens: 10 } },
      { provider: gemini, model: 'flash', limits: { rpd: 2, maxOutputTokens: 10 } },
    ] });
    await router.generateJson({ systemPrompt: 'a', userPrompt: 'b' });
    const second = await router.generateJson({ systemPrompt: 'a', userPrompt: 'b' });
    expect(second.model).toBe('flash');
    expect(calls).toEqual(['gemini:lite', 'gemini:flash']);
  });

  test('provider 429 cools only its model and falls through', async () => {
    const calls: string[] = [];
    const router = new AiRouter({ routes: [
      { provider: provider('groq', calls, true), model: 'qwen' },
      { provider: provider('gemini', calls), model: 'lite' },
    ] });
    await router.generateJson({ systemPrompt: 'a', userPrompt: 'b' });
    await router.generateJson({ systemPrompt: 'a', userPrompt: 'b' });
    expect(calls).toEqual(['groq:qwen', 'gemini:lite', 'gemini:lite']);
  });

  test('concurrent calls reserve RPM before awaiting the provider', async () => {
    const calls: string[] = [];
    const first = provider('gemini', calls);
    const second = provider('cloudflare', calls);
    const router = new AiRouter({ routes: [
      { provider: first, model: 'lite', limits: { rpm: 1 } },
      { provider: second, model: 'llama' },
    ] });
    const results = await Promise.all([
      router.generateJson({ systemPrompt: 'a', userPrompt: 'b' }),
      router.generateJson({ systemPrompt: 'a', userPrompt: 'b' }),
    ]);
    expect(results.map((result) => result.model)).toEqual(['lite', 'llama']);
  });

  test('quota reservations survive closing and reopening the SQLite store', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'homeasy-ai-quota-'));
    const path = join(dir, 'quota.sqlite');
    const calls: string[] = [];
    const routes = [
      { provider: provider('gemini', calls), model: 'lite', limits: { rpd: 1 } },
      { provider: provider('gemini', calls), model: 'fallback' },
    ];
    const first = new SqliteAiQuotaStore(path);
    const second = new SqliteAiQuotaStore(path);
    try {
      await new AiRouter({ routes, quotaStore: first }).generateJson({ systemPrompt: 'a', userPrompt: 'b' });
      first.close();
      const result = await new AiRouter({ routes, quotaStore: second }).generateJson({ systemPrompt: 'a', userPrompt: 'b' });
      expect(result.model).toBe('fallback');
      expect(calls).toEqual(['gemini:lite', 'gemini:fallback']);
    } finally {
      first.close();
      second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each(['valid', 'provider error'] as const)(
    'an unreconciled %s reservation protects the route after reopening SQLite', async (outcome) => {
      const dir = mkdtempSync(join(tmpdir(), 'homeasy-ai-quota-recovery-'));
      const path = join(dir, 'quota.sqlite');
      const first = new SqliteAiQuotaStore(path);
      const second = new SqliteAiQuotaStore(path);
      let now = Date.parse('2026-11-24T00:00:00Z');
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      const calls: string[] = [];
      const update = first.update.bind(first);
      jest.spyOn(first, 'update').mockImplementation((key, change) => {
        if (calls.length) throw new Error('quota storage unavailable during reconciliation');
        return update(key, change);
      });
      const params = { systemPrompt: 'a', userPrompt: 'b' };
      try {
        const initial = new AiRouter({ quotaStore: first, waitForQuota: false, routes: [
          { provider: provider('groq', calls, outcome === 'provider error'), model: 'primary' },
        ] });
        if (outcome === 'valid') await expect(initial.generateJson(params)).resolves.toMatchObject({ data: { ok: true } });
        else await expect(initial.generateJson(params)).rejects.toBeInstanceOf(AiUnavailableError);
        first.close();

        now += 10 * 60_000;
        const reopened = new AiRouter({ quotaStore: second, waitForQuota: false, routes: [
          { provider: provider('groq', calls), model: 'primary' },
          { provider: provider('gemini', calls), model: 'fallback' },
        ] });
        await expect(reopened.generateJson(params)).resolves.toMatchObject({ model: 'fallback' });
        expect(calls).toEqual(['groq:primary', 'gemini:fallback']);

        now += 28 * 60 * 60_000;
        await expect(reopened.generateJson(params)).resolves.toMatchObject({ model: 'primary' });
        expect(calls).toEqual(['groq:primary', 'gemini:fallback', 'groq:primary']);
      } finally {
        first.close();
        second.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test('memory quota updates roll back if the state mutation throws', () => {
    const store = new MemoryAiQuotaStore();
    store.update('route', (state) => { state.cooldownUntil = 123; });
    expect(() => store.update('route', (state) => {
      state.cooldownUntil = 456;
      throw new Error('aborted update');
    })).toThrow('aborted update');
    expect(store.update('route', (state) => state.cooldownUntil)).toBe(123);
  });

  test('repeated 503 responses increase cooldown and a success resets it', async () => {
    let now = Date.parse('2026-11-24T00:00:00Z');
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const calls: string[] = [];
    const primary = provider('gemini', calls);
    const success = primary.generateJson.bind(primary);
    let fail = true;
    primary.generateJson = async <T>(params: Parameters<AiProvider['generateJson']>[0]) => {
      if (!fail) return success<T>(params);
      calls.push('503');
      throw new ProviderError('HTTP 503', { provider: 'gemini', model: 'lite', startedAt: new Date(now).toISOString(), latencyMs: 1, success: false, schemaValid: false }, 60_000);
    };
    const router = new AiRouter({ routes: [
      { provider: primary, model: 'lite' },
      { provider: provider('gemini', calls), model: 'fallback' },
    ] });
    const run = () => router.generateJson({ systemPrompt: 'a', userPrompt: 'b' });
    await run();
    now += 80_000;
    await run();
    now += 80_000;
    await run();
    expect(calls.filter((call) => call === '503')).toHaveLength(2);
    now += 160_000;
    fail = false;
    expect((await run()).model).toBe('lite');
    fail = true;
    await run();
    now += 80_000;
    fail = false;
    expect((await run()).model).toBe('lite');
  });

  test('Cloudflare neuron ceiling is tracked separately from Gemini requests', async () => {
    const calls: string[] = [];
    const router = new AiRouter({ routes: [
      { provider: provider('cloudflare', calls), model: 'llama', limits: {
        dailyNeurons: 12, inputNeuronsPerMillion: 1_000_000,
        outputNeuronsPerMillion: 1_000_000, maxOutputTokens: 10,
      } },
      { provider: provider('gemini', calls), model: 'lite' },
    ] });
    await router.generateJson({ systemPrompt: 'a', userPrompt: 'b' });
    const second = await router.generateJson({ systemPrompt: 'a', userPrompt: 'b' });
    expect(second.model).toBe('lite');
    expect(calls).toEqual(['cloudflare:llama', 'gemini:lite']);
  });
});
