import { randomUUID } from 'node:crypto';
import { MemoryAiQuotaStore, type AiQuotaStore, type Attempt, type RouteState } from './quota-store';
import { AiUnavailableError, ProviderError, type AiRoute, type AiRouterConfig, type AiRouterResult, type AiRunMetric, type AiAttemptMetric } from './types';
import { nextPacificMidnight, nextUtcMidnight, pacificDay, utcDay } from './quota-clock';
import { estimateAiInputTokens } from './token-estimate';

// Test/explicit compatibility routers share process-local state by default.
const memoryQuota = new MemoryAiQuotaStore();
const MINUTE = 60_000;
const DAY = 86_400_000;
// Keep unknown outcomes conservative through a daily quota reset, including
// the bounded provider call and the possible 25-hour Pacific calendar day.
const RESERVATION_RETENTION = 27 * 60 * MINUTE;

function routeKey(route: AiRoute): string { return `${route.provider.name}:${route.model}`; }

function availability(state: RouteState, route: AiRoute, inputTokens: number, outputTokens: number, now: number): number {
  state.attempts = state.attempts.filter((attempt) => attempt.at > now - RESERVATION_RETENTION);
  const limits = route.limits ?? {};
  let readyAt = state.cooldownUntil;
  for (const attempt of state.attempts) {
    // A crashed or unreconciled request may have exhausted the provider's
    // quota or received Retry-After. Until its outcome commits, other callers
    // can use eligible fallback routes but cannot reuse this route.
    readyAt = Math.max(readyAt, attempt.pendingUntil ?? 0);
  }
  const minute = state.attempts.filter((attempt) => attempt.at > now - MINUTE);
  const rollingDay = state.attempts.filter((attempt) => attempt.at > now - DAY);
  const check = (attempts: Attempt[], limit: number | undefined, cost: number, amount: (a: Attempt) => number, window: number) => {
    if (!limit) return;
    if (cost > limit) { readyAt = Math.max(readyAt, now + DAY); return; }
    let used = attempts.reduce((sum, attempt) => sum + amount(attempt), 0);
    for (const attempt of attempts) {
      if (used + cost <= limit) break;
      readyAt = Math.max(readyAt, attempt.at + window);
      used -= amount(attempt);
    }
  };
  check(minute, limits.rpm, 1, () => 1, MINUTE);
  if (limits.rpd && route.provider.name === 'gemini') {
    const today = pacificDay(now);
    const usedToday = state.attempts.filter((attempt) => pacificDay(attempt.at) === today).length;
    if (usedToday + 1 > limits.rpd) readyAt = Math.max(readyAt, nextPacificMidnight(now));
  } else {
    check(rollingDay, limits.rpd, 1, () => 1, DAY);
  }
  check(minute, limits.tpm, inputTokens + outputTokens, (a) => a.inputTokens + a.outputTokens, MINUTE);
  check(minute, limits.inputTpm, inputTokens, (a) => a.inputTokens, MINUTE);
  check(rollingDay, limits.tpd, inputTokens + outputTokens, (a) => a.inputTokens + a.outputTokens, DAY);
  check(minute, limits.outputTpm, outputTokens, (a) => a.outputTokens, MINUTE);
  if (limits.dailyNeurons && limits.inputNeuronsPerMillion && limits.outputNeuronsPerMillion) {
    const neuronCost = (input: number, output: number) => Math.ceil(
      (input * limits.inputNeuronsPerMillion! + output * limits.outputNeuronsPerMillion!) / 1_000_000,
    );
    const today = utcDay(now);
    const usedToday = state.attempts.filter((attempt) => utcDay(attempt.at) === today)
      .reduce((sum, attempt) => sum + neuronCost(attempt.inputTokens, attempt.outputTokens), 0);
    if (usedToday + neuronCost(inputTokens, outputTokens) > limits.dailyNeurons) {
      readyAt = Math.max(readyAt, nextUtcMidnight(now));
    }
  }
  return readyAt;
}

export class AiRouter {
  private routes: AiRoute[];
  private quotaStore: AiQuotaStore;
  private waitForQuota: boolean;
  private onMetric?: (metric: AiRunMetric) => void;

  constructor(config: AiRouterConfig) {
    this.routes = (config.routes ?? config.providers?.map((provider) => ({ provider, model: '' })) ?? [])
      .filter((route) => route.provider.isAvailable());
    this.onMetric = config.onMetric;
    this.waitForQuota = config.waitForQuota ?? true;
    this.quotaStore = config.quotaStore ?? memoryQuota;
  }

  private record(metric: AiRunMetric): void {
    try { this.onMetric?.(metric); } catch { /* Observability must not affect extraction. */ }
  }

  async generateJson<T>(params: {
    systemPrompt: string;
    userPrompt: string;
    validate?: (data: T) => boolean | string;
    model?: string;
    temperature?: number;
    schema?: Record<string, unknown>;
    maxOutputTokens?: number;
    media?: { data: string; mimeType: string };
    estimatedInputTokens?: number;
    onAttempt?: (metric: AiAttemptMetric) => void;
  }): Promise<AiRouterResult<T>> {
    if (!this.routes.length) throw new AiUnavailableError('AI inference is unavailable on this host or no provider is configured', Date.now() + 300_000);
    const metrics: AiRunMetric[] = [];
    const { onAttempt, ...providerParams } = params;
    const callId = randomUUID();
    const recordAttempt = (metric: AiRunMetric, fallbackDepth: number) => {
      const attemptIndex = metrics.length;
      metrics.push(metric);
      this.record(metric);
      try { onAttempt?.({ ...metric, callId, attemptIndex, fallbackDepth }); }
      catch { console.warn('[AiRouter] Attempt observer failed'); }
    };
    let lastError: unknown = new Error('All configured AI model budgets are exhausted');
    const retryByRoute = new Map<number, number>();
    // Wait once for a short minute-window reset rather than dropping a whole batch.
    for (let pass = 0; pass < 2; pass++) {
      let nextReady = Infinity;
      for (const [routeIndex, route] of this.routes.entries()) {
        // Explicit model requests may select a configured route, never create an uncapped one.
        if (params.model && route.model && params.model !== route.model) continue;
        const model = route.model || params.model || undefined;
        const activeRoute = { ...route, model: model ?? '' };
        const inputTokens = Math.max(estimateAiInputTokens(route.provider.name, activeRoute.model, params.systemPrompt, params.userPrompt), params.estimatedInputTokens ?? 0);
        const maxOutputTokens = Math.min(params.maxOutputTokens ?? route.limits?.maxOutputTokens ?? 1024,
          route.limits?.maxOutputTokens ?? Infinity, route.limits?.outputTpm ?? Infinity);
        const now = Date.now();
        const key = routeKey(activeRoute);
        const attemptId = randomUUID();
        let readyAt: number;
        try {
          readyAt = this.quotaStore.update(key, (state) => {
            const ready = availability(state, activeRoute, inputTokens, maxOutputTokens, now);
            if (ready <= now) state.attempts.push({
              id: attemptId, at: now, inputTokens, outputTokens: maxOutputTokens,
              pendingUntil: now + RESERVATION_RETENTION,
            });
            return ready;
          });
        } catch {
          throw new AiUnavailableError('AI quota reservation failed', Date.now() + 300_000);
        }
        if (readyAt > now) {
          retryByRoute.set(routeIndex, readyAt);
          nextReady = Math.min(nextReady, readyAt);
          continue;
        }
        const reconcile = (metric: AiRunMetric, error?: ProviderError) => {
          const until = this.quotaStore.update(key, (state) => {
            const attempt = state.attempts.find((entry) => entry.id === attemptId);
            if (attempt) {
              attempt.inputTokens = metric.inputTokens ?? inputTokens;
              attempt.outputTokens = metric.outputTokens ?? maxOutputTokens;
              delete attempt.pendingUntil;
            }
            if (error) {
              const overloaded = /503|overloaded|high demand|UNAVAILABLE/i.test(error.message + ' ' + (metric.failureReason ?? ''));
              if (overloaded) {
                state.consecutiveOverloads++;
                const delay = [65_000, 120_000, 300_000, 900_000][Math.min(state.consecutiveOverloads - 1, 3)];
                state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + delay + Math.floor(Math.random() * 5_000));
              }
              if (error.retryAfterMs) state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + error.retryAfterMs);
              if (!error.retryAfterMs && /429|RESOURCE_EXHAUSTED/i.test(error.message)) {
                state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + 65_000);
              }
            } else if (metric.success) {
              state.consecutiveOverloads = 0;
            }
            return availability(state, activeRoute, inputTokens, maxOutputTokens, Date.now());
          });
          const reconciledAt = Date.now();
          retryByRoute.set(routeIndex, until > reconciledAt ? until : reconciledAt + 300_000);
        };
        let response: { data: T; metric: AiRunMetric };
        try {
          response = await route.provider.generateJson<T>({ ...providerParams, model, maxOutputTokens });
        } catch (err) {
          lastError = err;
          const metric: AiRunMetric = err instanceof ProviderError
            ? { ...err.metric, fallbackUsed: routeIndex > 0 }
            : {
              provider: route.provider.name,
              model: model ?? activeRoute.model,
              startedAt: new Date(now).toISOString(),
              latencyMs: Date.now() - now,
              success: false,
              schemaValid: false,
              failureReason: err instanceof Error ? err.message : String(err),
              fallbackUsed: routeIndex > 0,
            };
          const providerError = err instanceof ProviderError
            ? err : new ProviderError(metric.failureReason ?? 'Unknown provider error', metric, 65_000);
          recordAttempt(metric, routeIndex);
          try {
            reconcile(metric, providerError);
          } catch {
            throw new AiUnavailableError('AI quota reconciliation failed', Date.now() + Math.max(300_000, providerError.retryAfterMs ?? 0));
          }
          console.warn(`[AiRouter] ${routeKey(activeRoute)} failed: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
        const { data, metric } = response;
        let validation: boolean | string;
        try {
          validation = params.validate ? params.validate(data) : true;
        } catch (err) {
          validation = err instanceof Error ? err.message : 'Schema/domain validation failed';
        }
        const finalMetric: AiRunMetric = {
          ...metric,
          schemaValid: validation === true,
          failureReason: validation === true
            ? metric.failureReason
            : typeof validation === 'string' ? validation : 'Schema/domain validation failed',
          fallbackUsed: routeIndex > 0,
        };
        recordAttempt(finalMetric, routeIndex);
        try {
          reconcile(metric);
        } catch {
          // A reservation already committed before this request. Keep valid output,
          // but never spend additional quota in this call after a ledger failure.
          console.error('[AiRouter] AI quota reconciliation failed');
          if (validation !== true) throw new AiUnavailableError('AI quota reconciliation failed', Date.now() + 300_000);
        }
        if (validation === true) return { data, metrics, providerName: route.provider.name, model: metric.model, fallbackDepth: routeIndex };
        lastError = new Error(typeof validation === 'string' ? validation : 'Schema/domain validation failed');
        console.warn(`[AiRouter] ${routeKey(activeRoute)} invalid output; trying next model`);
      }
      const wait = nextReady - Date.now();
      if (this.waitForQuota && pass === 0 && Number.isFinite(wait) && wait > 0 && wait <= MINUTE + 1000) {
        await new Promise((resolve) => setTimeout(resolve, wait + 10));
      } else break;
    }
    const retryAt = Math.min(...retryByRoute.values());
    throw new AiUnavailableError(`All AI models failed or reached their configured limits. Last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`, Math.max(Date.now() + MINUTE, Number.isFinite(retryAt) ? retryAt : Date.now() + 300_000));
  }
}

/** Test-only: avoid quota state leaking between isolated unit tests. */
export function resetAiRouterLimits(): void { memoryQuota.clear(); }
