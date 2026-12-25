import sharp from 'sharp';
import type { Page } from 'playwright';
import type { FacebookMediaBatch } from './facebook-media-outbox';
import type { RawListing } from './schemas';
import { facebookPostIdentity } from './facebook-og-media-refresh';
import { detectFacebookChallenge } from './fb-runtime';

import { extractEmbeddedFacebookJson, extractVerifiedStoryGallery, extractVerifiedStoryEvidence, extractVerifiedMarketplaceGallery, trustedCdnUrl, canonicalFacebookGroupId, facebookGroupMatches, validMarketplaceBinding, sameMarketplaceBinding, type MarketplaceGalleryBinding, type VerifiedFacebookPhoto, type StoryPhotoEvidence } from './facebook-story-media';
export type { VerifiedFacebookPhoto } from './facebook-story-media';

export interface MediaCaptureRequest {
  postUrl: string;
  expectedCount: number;
  expectedPhotoIds?: string[];
  marketplace?: MarketplaceGalleryBinding;
}

export function automaticMediaCaptureRequest(postUrl: string, postId: string | undefined, evidence?: StoryPhotoEvidence): MediaCaptureRequest | null {
  const identity = facebookPostIdentity(postUrl);
  if (!identity || !postId || !/^\d+$/.test(postId) || identity.postId !== postId || !evidence) return null;
  const expectedPhotoIds = evidence.photos.map(photo => photo.anchorId);
  if (expectedPhotoIds.length < 1 || !Number.isSafeInteger(evidence.declaredCount) || evidence.declaredCount > 50 ||
      new Set(expectedPhotoIds).size !== expectedPhotoIds.length ||
      !evidence.photos.every(photo => /^\d+$/.test(photo.anchorId) && trustedCdnUrl(photo.sourceUrl))) return null;
  if (evidence.status === 'complete' && evidence.declaredCount === expectedPhotoIds.length) {
    return { postUrl, expectedCount: expectedPhotoIds.length, expectedPhotoIds };
  }
  if (evidence.status === 'partial' && evidence.declaredCount > expectedPhotoIds.length && validMarketplaceBinding(evidence.marketplace)) {
    return { postUrl, expectedCount: evidence.declaredCount, expectedPhotoIds, marketplace: evidence.marketplace };
  }
  return null;
}

/** Explicit opt-in only: a request must match a post admitted to this exact ingestion batch. */
export function selectMediaCaptureRequests(listings: RawListing[], requests: MediaCaptureRequest[]): MediaCaptureRequest[] {
  const available = new Set(listings.flatMap((listing) => {
    const identity = facebookPostIdentity(listing.source_url ?? listing.url ?? '');
    return identity && (!listing.facebook_post_id || listing.facebook_post_id === identity.postId)
      ? [`${canonicalFacebookGroupId(identity.groupId)}:${identity.postId}`] : [];
  }));
  const selected = new Map<string, MediaCaptureRequest>();
  for (const request of requests) {
    const identity = facebookPostIdentity(request.postUrl);
    if (!identity || !Number.isSafeInteger(request.expectedCount) || request.expectedCount < 1 || request.expectedCount > 50) continue;
    const key = `${canonicalFacebookGroupId(identity.groupId)}:${identity.postId}`;
    if (available.has(key) && !selected.has(key)) selected.set(key, request);
  }
  return [...selected.values()];
}

/** Normal publication requires a complete album; explicit recovery may select a verified partial album. */
export function parseVerifiedPostGallery(html: string, postUrl: string, expectedCount: number, allowPartial = false): VerifiedFacebookPhoto[] | null {
  return extractVerifiedStoryGallery(extractEmbeddedFacebookJson(html), postUrl, expectedCount, allowPartial);
}

/** Sharp drops EXIF by default; both derivatives have fixed upper dimensions. */
export async function convertGalleryPhoto(input: Buffer): Promise<{ full: Buffer; thumb: Buffer }> {
  if (input.length < 1 || input.length > 8_000_000) throw new Error('Source image outside byte limit');
  const metadata = await sharp(input, { limitInputPixels: 40_000_000 }).metadata();
  if (!['jpeg', 'png', 'webp', 'avif'].includes(metadata.format ?? '') || (metadata.pages ?? 1) !== 1) {
    throw new Error('Unsupported source image');
  }
  const full = await sharp(input).rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 75 }).toBuffer();
  const thumb = await sharp(input).rotate().resize(400, 400, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 65 }).toBuffer();
  return { full, thumb };
}

export async function downloadPhoto(url: string, fetcher: typeof fetch): Promise<Buffer> {
  if (!trustedCdnUrl(url)) throw new Error('Untrusted Facebook image URL');
  const response = await fetcher(url, { redirect: 'manual', signal: AbortSignal.timeout(20_000), headers: { accept: 'image/jpeg,image/png,image/webp,image/avif' } });
  if (response.status !== 200 || !['image/jpeg', 'image/png', 'image/webp', 'image/avif']
    .includes(response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '')) {
    await response.body?.cancel();
    throw new Error('Invalid Facebook image response');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Empty Facebook image response');
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 8_000_000) throw new Error('Facebook image exceeds byte limit');
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  if (!length) throw new Error('Empty Facebook image');
  return Buffer.concat(chunks);
}

async function captureMarketplaceGallery(
  page: Page, binding: MarketplaceGalleryBinding, expectedCount: number, preview: VerifiedFacebookPhoto[],
): Promise<VerifiedFacebookPhoto[] | null> {
  if (await detectFacebookChallenge(page)) return null;
  const path = `/marketplace/item/${binding.productId}`;
  const response = await page.goto(`https://www.facebook.com${path}/`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  if (response?.status() !== 200) return null;
  let prior: VerifiedFacebookPhoto[] | null = null;
  const prefix = preview.map(photo => photo.anchorId);
  for (let attempt = 0; attempt < 8; attempt++) {
    const landed = new URL(page.url());
    if (landed.protocol !== 'https:' || landed.username || landed.password || landed.port ||
        !['facebook.com', 'www.facebook.com', 'web.facebook.com'].includes(landed.hostname) ||
        landed.pathname.replace(/\/$/, '') !== path) return null;
    const current = extractVerifiedMarketplaceGallery(extractEmbeddedFacebookJson(await page.content()), binding, expectedCount, prefix);
    if (current && prior && JSON.stringify(current) === JSON.stringify(prior)) {
      return await detectFacebookChallenge(page) ? null : current;
    }
    prior = current;
    await page.waitForTimeout(1500);
  }
  return null;
}

/** Call only on the pinned Mac session with an independently verified expected photo count. */
export async function captureFacebookPostMedia(
  page: Page, postUrl: string, expectedCount: number, fetcher: typeof fetch = fetch, allowPartial = false, persistedGroupId?: string,
  expectedPhotoIds?: string[], marketplace?: MarketplaceGalleryBinding,
): Promise<FacebookMediaBatch | null> {
  const identity = facebookPostIdentity(postUrl);
  if (!identity || !Number.isSafeInteger(expectedCount) || expectedCount < 1 || expectedCount > 50) return null;
  if (persistedGroupId && !facebookGroupMatches(persistedGroupId, identity.groupId)) return null;
  if (marketplace && (!validMarketplaceBinding(marketplace) || allowPartial || !expectedPhotoIds?.length ||
      expectedPhotoIds.length >= expectedCount || new Set(expectedPhotoIds).size !== expectedPhotoIds.length ||
      !expectedPhotoIds.every(id => /^\d+$/.test(id)))) return null;
  const initial = facebookPostIdentity(page.url());
  const alreadyOnPost = initial && facebookGroupMatches(initial.groupId, identity.groupId) && initial.postId === identity.postId;
  for (let navigation = 0; navigation < 2; navigation++) {
    if (navigation > 0 || !alreadyOnPost) {
      await page.goto(postUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    }
    const landed = facebookPostIdentity(page.url());
    if (!landed || !facebookGroupMatches(landed.groupId, identity.groupId) || landed.postId !== identity.postId) return null;
    let prior: VerifiedFacebookPhoto[] | null = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      const html = await page.content();
      let current: VerifiedFacebookPhoto[] | null;
      if (marketplace) {
        const evidence = extractVerifiedStoryEvidence(extractEmbeddedFacebookJson(html), postUrl);
        current = evidence && evidence.declaredCount === expectedCount &&
          (evidence.status === 'complete' || (evidence.status === 'partial' && sameMarketplaceBinding(evidence.marketplace, marketplace))) &&
          expectedPhotoIds!.every((id, index) => evidence.photos[index]?.anchorId === id) ? evidence.photos : null;
      } else {
        current = parseVerifiedPostGallery(html, postUrl, expectedCount, allowPartial);
      }
      if (current && prior && JSON.stringify(current) === JSON.stringify(prior)) {
        if (!marketplace && expectedPhotoIds && (expectedPhotoIds.length !== current.length ||
            !current.every((photo, index) => photo.anchorId === expectedPhotoIds[index]))) return null;
        const fullGallery = marketplace && current.length < expectedCount
          ? await captureMarketplaceGallery(page, marketplace, expectedCount, current)
          : current;
        if (!fullGallery || fullGallery.length !== expectedCount) return null;
        const photos: FacebookMediaBatch['photos'] = [];
        for (const photo of fullGallery) {
          const original = await downloadPhoto(photo.sourceUrl, fetcher);
          const converted = await convertGalleryPhoto(original);
          photos.push({ sourceUrl: photo.sourceUrl, anchorId: photo.anchorId,
            fullBase64: converted.full.toString('base64'), thumbBase64: converted.thumb.toString('base64') });
        }
        return { groupId: persistedGroupId ?? identity.groupId, postId: identity.postId, capturedAt: new Date().toISOString(), photos };
      }
      prior = current;
      await page.waitForTimeout(1500);
    }
  }
  return null;
}
