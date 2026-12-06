import { z } from 'zod';

export const KHMER24_RUN_SUMMARY_PATH = '/api/v1/internal/khmer24/run-summary';
export const KHMER24_WINDOWS = ['09:00', '13:00', '18:00'] as const;
export const KHMER24_RETENTION_MS = 90 * 86400_000;
export const KHMER24_MAX_LISTINGS = 500;

const slot = z.string().regex(/^\d{4}-\d{2}-\d{2}T(?:09|13|18):00$/).refine(value => {
  const date = new Date(value + ':00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 16) === value;
});
const count = z.number().int().min(0).max(KHMER24_MAX_LISTINGS);
export const khmer24RunSummarySchema = z.object({
  runId: slot,
  windows: z.array(slot).min(1).max(3),
  revision: z.number().int().min(1).max(1_000_000),
  startedAtMs: z.number().int().min(0).max(8_640_000_000_000_000),
  finishedAtMs: z.number().int().min(0).max(8_640_000_000_000_000),
  collection: z.enum(['success', 'error']),
  collectionError: z.enum(['collector_failed', 'interrupted', 'invalid_result']).nullable(),
  collected: count,
  delivery: z.enum(['not_required', 'delivered', 'error']),
  deliveryFailures: z.number().int().min(0).max(1_000_000),
  summaryFailures: z.number().int().min(0).max(1_000_000),
}).strict().superRefine((value, ctx) => {
  const windows = value.windows;
  if (windows.at(-1) !== value.runId || windows.some((window, i) =>
    window.slice(0, 10) !== value.runId.slice(0, 10) || (i > 0 && window <= windows[i - 1]))) {
    ctx.addIssue({ code: 'custom', message: 'Invalid window sequence' });
  }
  if (value.finishedAtMs < value.startedAtMs || value.startedAtMs < Date.parse(value.runId + ':00+07:00')) {
    ctx.addIssue({ code: 'custom', message: 'Invalid run timing' });
  }
  if ((value.collection === 'error') !== (value.collectionError !== null) ||
      (value.collection === 'error' && value.collected !== 0) ||
      (value.collected === 0) !== (value.delivery === 'not_required') ||
      (value.delivery === 'error' && value.deliveryFailures === 0)) {
    ctx.addIssue({ code: 'custom', message: 'Inconsistent collection or delivery result' });
  }
});
export type Khmer24RunSummary = z.infer<typeof khmer24RunSummarySchema>;
export const khmer24RunAckSchema = z.object({
  runId: slot, revision: z.number().int().min(1).max(1_000_000), accepted: z.literal(true),
}).strict();
