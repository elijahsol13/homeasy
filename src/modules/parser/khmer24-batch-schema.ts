import { z } from 'zod';
import { RawListingSchema } from './schemas';

const validKhmer24DetailUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && ['khmer24.com', 'www.khmer24.com'].includes(url.hostname) &&
      /(?:adid-|adid\/)(\d+)/i.test(url.pathname);
  } catch { return false; }
};

export const khmer24RawListingSchema = RawListingSchema.superRefine((listing, ctx) => {
    const url = listing.source_url ?? listing.url;
    if (!url || !validKhmer24DetailUrl(url) || (listing.url && !validKhmer24DetailUrl(listing.url))) {
      ctx.addIssue({ code: 'custom', message: 'Invalid Khmer24 detail URL' });
    }
    if (listing.raw_text && listing.raw_text.length > 64000) {
      ctx.addIssue({ code: 'custom', message: 'Listing text too long' });
    }
    if (listing.source_text_origin && !listing.source_title?.trim()) {
      ctx.addIssue({ code: 'custom', message: 'Acquired Khmer24 text requires an original heading' });
    }
    if (listing.photos.length > 60) ctx.addIssue({ code: 'custom', message: 'Too many photos' });
});

export const khmer24BatchSchema = z.object({
  target: z.object({
    name: z.literal('Khmer24 Siem Reap'),
    url: z.literal('https://www.khmer24.com/en'),
    city: z.literal('siem_reap'),
  }).strict(),
  runId: z.string().regex(/^\d{4}-\d{2}-\d{2}T(?:09|13|18):00$/).optional(),
  batchId: z.string().uuid().optional(),
  acquiredAt: z.string().datetime({ precision: 3 }).optional(),
  listings: z.array(khmer24RawListingSchema).min(1).max(10),
}).strict().superRefine((batch, ctx) => {
  if (batch.runId === undefined && batch.batchId === undefined && batch.acquiredAt === undefined) return;
  if (!batch.runId || !batch.batchId || !batch.acquiredAt) {
    ctx.addIssue({ code: 'custom', message: 'Incomplete acquisition identity' });
    return;
  }
  const slot = Date.parse(batch.runId + ':00+07:00');
  const acquired = Date.parse(batch.acquiredAt);
  if (!Number.isFinite(slot) || new Date(slot + 7 * 3600_000).toISOString().slice(0, 16) !== batch.runId ||
      acquired < slot || acquired > Date.now() + 5 * 60_000) {
    ctx.addIssue({ code: 'custom', message: 'Invalid acquisition timing' });
  }
});
