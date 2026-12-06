import { dirname, join } from 'node:path';
import { env } from '../../config/env';
import { SqliteAiQuotaStore } from './quota-store';
import { GeminiProvider } from './gemini.provider';
import { GroqProvider } from './groq.provider';
import { AiRouter } from './router';
import type { AiModelLimits, AiRoute, AiRunMetric } from './types';

/** Standard Gemini text models with a documented free tier (not free Batch/Flex). */
export const GEMINI_FREE_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
] as const;

// User-provided AI Studio project limits, 2026-11-24. The number BEFORE '/' in
// the dashboard is consumption; only the denominator belongs here.
// These can change with project tier and should be rechecked in AI Studio.
export const GEMINI_PROJECT_LIMITS: Record<(typeof GEMINI_FREE_MODELS)[number], AiModelLimits> = {
  'gemini-3.8-flash': { rpm: 5, inputTpm: 250_000, rpd: 20, maxOutputTokens: 2048 },
  'gemini-3.6-flash': { rpm: 5, inputTpm: 250_000, rpd: 20, maxOutputTokens: 2048 },
  'gemini-3.5-flash-lite': { rpm: 15, inputTpm: 250_000, rpd: 500, maxOutputTokens: 2048 },
  'gemini-3.1-flash-lite': { rpm: 15, inputTpm: 250_000, rpd: 500, maxOutputTokens: 2048 },
};

function overrides(): Record<string, AiModelLimits> {
  if (!process.env.AI_MODEL_LIMITS_JSON) return {};
  const parsed: unknown = JSON.parse(process.env.AI_MODEL_LIMITS_JSON);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('AI_MODEL_LIMITS_JSON must be an object');
  const valid = ['rpm', 'rpd', 'tpm', 'inputTpm', 'tpd', 'outputTpm', 'maxOutputTokens', 'dailyNeurons', 'inputNeuronsPerMillion', 'outputNeuronsPerMillion'];
  for (const [route, limits] of Object.entries(parsed)) {
    if (!limits || typeof limits !== 'object' || Array.isArray(limits)) throw new Error(`Invalid limits for ${route}`);
    for (const [name, value] of Object.entries(limits)) {
      if (!valid.includes(name) || typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
        throw new Error(`Invalid AI_MODEL_LIMITS_JSON ${route}.${name}`);
      }
    }
  }
  return parsed as Record<string, AiModelLimits>;
}

export function isRemoteCollector(): boolean {
  return env.HOMEASY_DEPLOYMENT_ROLE !== 'vps' && Boolean(env.FB_INGEST_URL || env.K24_INGEST_URL);
}

const productionQuotaStore = env.NODE_ENV === 'test' ? undefined
  : new SqliteAiQuotaStore(join(dirname(env.DATABASE_PATH), 'ai-quota.sqlite'));

// Published Groq Free plan limits for Qwen and both GPT-OSS models, 2026-11-24.
// outputTpm is an additional conservative Homeasy cap, not a published quota.
const GROQ_FREE_LIMITS: AiModelLimits = { rpm: 30, rpd: 1000, tpm: 8000, tpd: 200_000, outputTpm: 1000, maxOutputTokens: 1000 };
const GROQ_FREE_MODELS = ['qwen/qwen3.8-27b', 'openai/gpt-oss-20b', 'openai/gpt-oss-120b'];

function cappedLimits(provider: string, model: string, limits: AiModelLimits): AiModelLimits {
  const configured = overrides();
  return Object.fromEntries(Object.entries(limits).map(([name, value]) => {
    const cap = name === 'maxOutputTokens' ? value : Math.max(1, Math.floor(value * 0.8));
    const override = configured[`${provider}:${model}`]?.[name as keyof AiModelLimits];
    return [name, Math.min(cap, override ?? cap)];
  })) as AiModelLimits;
}

function cappedRoute(provider: AiRoute['provider'], model: string, limits: AiModelLimits): AiRoute {
  return { provider, model, limits: cappedLimits(provider.name, model, limits) };
}

/** Identical capped limits for offline preflight and network reservations. */
export function getBenchmarkModelLimits(model: string): AiModelLimits {
  if (Object.hasOwn(GEMINI_PROJECT_LIMITS, model)) {
    return cappedLimits('gemini', model, GEMINI_PROJECT_LIMITS[model as keyof typeof GEMINI_PROJECT_LIMITS]);
  }
  if (model === 'gemini-4-hydrogen') {
    return cappedLimits('gemini', model, { rpm: 5, inputTpm: 250_000, rpd: 20, maxOutputTokens: 2048 });
  }
  if (['gemma-4-26b-a4b-it', 'gemma-4-31b-it'].includes(model)) {
    return cappedLimits('gemini', model, { rpm: 30, inputTpm: 16_000, rpd: 14_400, maxOutputTokens: 2048 });
  }
  if (GROQ_FREE_MODELS.includes(model)) return cappedLimits('groq', model, GROQ_FREE_LIMITS);
  throw new Error('Model is outside the free benchmark allowlist');
}

export function createAiRouter(onMetric?: (metric: AiRunMetric) => void, geminiOnly = false): AiRouter {
  const gemini = new GeminiProvider();
  const routes = GEMINI_FREE_MODELS.map((model) => cappedRoute(gemini, model, GEMINI_PROJECT_LIMITS[model]));
  if (!geminiOnly && env.AI_GROQ_FREE_TIER_CONFIRMED) {
    const groq = new GroqProvider();
    routes.unshift(cappedRoute(groq, 'qwen/qwen3.8-27b', GROQ_FREE_LIMITS));
    routes.splice(2, 0, cappedRoute(groq, 'openai/gpt-oss-120b', GROQ_FREE_LIMITS));
  }
  return new AiRouter({ routes: isRemoteCollector() ? [] : routes, onMetric, quotaStore: productionQuotaStore });
}

/** Benchmark routes use the same reservation ledger as production, without
 * enabling experimental models in the normal cascade. */
export function createBenchmarkAiRouter(model: string, onMetric?: (metric: AiRunMetric) => void): AiRouter {
  if (isRemoteCollector()) throw new Error('AI benchmark must run on the inference host (VPS in remote collector mode)');
  const limits = getBenchmarkModelLimits(model);
  const isGroq = GROQ_FREE_MODELS.includes(model);
  if (isGroq && !env.AI_GROQ_FREE_TIER_CONFIRMED) throw new Error('Groq project Free plan must be verified before enabling requests');
  const route: AiRoute = { provider: isGroq ? new GroqProvider() : new GeminiProvider(), model, limits };
  return new AiRouter({ routes: [route], onMetric, quotaStore: productionQuotaStore, waitForQuota: false });
}
