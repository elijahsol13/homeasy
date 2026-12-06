import { GeminiProvider } from '../src/modules/ai/gemini.provider';

describe('Gemini request deadline', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  test('aborts a stalled SDK request after two minutes without a hidden retry', async () => {
    jest.useFakeTimers();
    let signal: AbortSignal | null | undefined;
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      signal = init?.signal;
      if (!signal) return Promise.reject(new Error('Missing request deadline'));
      return new Promise<Response>((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
      });
    });
    const provider = new GeminiProvider('test-key');
    const result = provider.generateJson({ systemPrompt: 'system', userPrompt: 'test listing' })
      .catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(signal).toBeDefined();
    await jest.advanceTimersByTimeAsync(119_999);
    expect(signal?.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    expect(await result).toMatchObject({
      message: expect.stringMatching(/Gemini: .*timeout/i),
      retryAfterMs: 60_000,
      metric: { success: false, schemaValid: false },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
