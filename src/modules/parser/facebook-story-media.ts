import * as cheerio from 'cheerio';
import type { FbGraphQLStoryNode } from './facebook.scraper';
import { facebookPostIdentity } from './facebook-og-media-refresh';

export interface VerifiedFacebookPhoto {
  anchorId: string;
  sourceUrl: string;
}

export function extractStoriesFromGraphQL(root: unknown): FbGraphQLStoryNode[] {
  const stories: FbGraphQLStoryNode[] = [];
  const visited = new Set<unknown>();

  function walk(curr: unknown): void {
    if (!curr || typeof curr !== 'object' || visited.has(curr)) return;
    visited.add(curr);

    if (Array.isArray(curr)) {
      for (const item of curr) walk(item);
      return;
    }

    const obj = curr as Record<string, unknown>;

    // Check if current object represents a top-level Story node
    const isStory =
      (obj.__typename === 'Story' && (obj.id != null || obj.post_id != null || obj.comet_sections != null)) ||
      (obj.comet_sections != null && typeof obj.comet_sections === 'object');

    if (isStory) {
      stories.push(obj as FbGraphQLStoryNode);
      // A Story's internal comet_sections contain child story fragments of the same post.
      // Avoid recursing deeper inside this story node for other stories.
      return;
    }

    // Traverse children
    for (const val of Object.values(obj)) {
      walk(val);
    }
  }

  walk(root);
  return stories;
}

/** Parse GraphQL batches and embedded JSON without evaluating page scripts. */
export function parseFacebookJson(text: string): unknown[] {
  const clean = text.trim().replace(/^for\s*\(\s*;\s*\);/, '');
  try { return [JSON.parse(clean)]; } catch { /* newline-delimited response */ }
  return clean.split(/\r?\n/).flatMap(line => {
    try { return [JSON.parse(line.trim().replace(/^for\s*\(\s*;\s*\);/, ''))]; } catch { return []; }
  });
}

export function extractEmbeddedFacebookJson(html: string): unknown[] {
  const $ = cheerio.load(html);
  return $('script[type="application/json"]').toArray().flatMap(script => parseFacebookJson($(script).text()));
}

export function trustedCdnUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    const host = url.hostname.toLowerCase();
    if (host !== 'fbcdn.net' && !host.endsWith('.fbcdn.net')) return null;
    return url.href;
  } catch { return null; }
}

/** The numeric ID was independently verified against the siemreaprealestate group. */
export function canonicalFacebookGroupId(groupId: string): string {
  return groupId.toLowerCase() === 'siemreaprealestate' ? '307238336046867' : groupId.toLowerCase();
}

export function facebookGroupMatches(left: string, right: string): boolean {
  return canonicalFacebookGroupId(left) === canonicalFacebookGroupId(right);
}

export function storyPostPermalinks(story: FbGraphQLStoryNode): string[] {
  const metadata = story.comet_sections?.context_layout?.story?.comet_sections?.metadata;
  const urls = [story.url,
    ...(Array.isArray(metadata) ? metadata.map(meta => meta?.story?.url) : []),
    story.comet_sections?.content?.story?.wwwURL, story.shareable?.url];
  return urls.filter((url): url is string => typeof url === 'string' && facebookPostIdentity(url) !== null);
}

export function storyPostIdentities(story: FbGraphQLStoryNode): Array<{ postId: string; groupId: string }> {
  return storyPostPermalinks(story).map(url => facebookPostIdentity(url)!);
}

export function storyNumericPostIds(story: FbGraphQLStoryNode): string[] {
  return [story.post_id, story.id].filter((id): id is string => typeof id === 'string' && /^\d+$/.test(id));
}

export interface StoryPhotoEvidence {
  photos: VerifiedFacebookPhoto[];
  status: 'absent' | 'invalid' | 'partial' | 'complete';
  declaredCount: number;
  marketplace?: MarketplaceGalleryBinding;
}

export interface MarketplaceGalleryBinding {
  targetId: string;
  productId: string;
}

export function validMarketplaceBinding(binding: MarketplaceGalleryBinding | undefined): binding is MarketplaceGalleryBinding {
  return !!binding && typeof binding.targetId === 'string' && /^\d+$/.test(binding.targetId) &&
    typeof binding.productId === 'string' && /^\d+$/.test(binding.productId);
}

export function sameMarketplaceBinding(left: MarketplaceGalleryBinding | undefined, right: MarketplaceGalleryBinding | undefined): boolean {
  return validMarketplaceBinding(left) && validMarketplaceBinding(right) &&
    left.targetId === right.targetId && left.productId === right.productId;
}

/** Only direct Photo media from this Story's own attachment layout is eligible. */
export function extractStructuredStoryPhotos(node: FbGraphQLStoryNode): StoryPhotoEvidence {
  const photos = new Map<string, VerifiedFacebookPhoto>();
  let valid = true;
  let declaredCount = 0;
  const standaloneIds = new Set<string>();
  const attachments = node.comet_sections?.content?.story?.attachments;
  if (!Array.isArray(attachments) || !attachments.length) return { photos: [], status: 'absent', declaredCount: 0 };
  for (const item of attachments) {
    const attachment = item?.styles?.attachment;
    if (!attachment) { valid = false; continue; }
    const album = attachment.all_subattachments;
    const candidates = album ? (Array.isArray(album.nodes) ? album.nodes.map(sub => sub?.media) : []) : [attachment.media];
    const albumIds = new Set<string>();
    for (const media of candidates) {
      if (media?.__typename !== 'Photo' || typeof media.id !== 'string' || !/^\d+$/.test(media.id)) {
        valid = false;
        continue;
      }
      const sourceUrl = [media.photo_image?.uri, media.image?.uri]
        .map(uri => typeof uri === 'string' ? trustedCdnUrl(uri) : null).find(Boolean);
      if (!sourceUrl) { valid = false; continue; }
      albumIds.add(media.id);
      if (!photos.has(media.id)) photos.set(media.id, { anchorId: media.id, sourceUrl });
    }
    if (album) {
      if (typeof album.count !== 'number' || !Number.isSafeInteger(album.count) || album.count < albumIds.size || !albumIds.size) valid = false;
      else {
        declaredCount += album.count;
        if (album.count === albumIds.size && album.page_info?.has_next_page) valid = false;
      }
    } else for (const id of albumIds) standaloneIds.add(id);
  }
  declaredCount += standaloneIds.size;
  const status = !valid || !photos.size || declaredCount < photos.size ? 'invalid'
    : declaredCount > photos.size ? 'partial' : 'complete';
  const evidence: StoryPhotoEvidence = { photos: [...photos.values()], status, declaredCount };
  const attachment = attachments.length === 1 ? attachments[0]?.styles?.attachment : undefined;
  const target = attachment?.target;
  if (status === 'partial' && attachment?.all_subattachments && target?.__typename === 'GroupCommerceProductItem' &&
      typeof target.id === 'string' && typeof target.product_item?.id === 'string') {
    const marketplace = { targetId: target.id, productId: target.product_item.id };
    if (validMarketplaceBinding(marketplace)) evidence.marketplace = marketplace;
  }
  return evidence;
}

/** Reconcile every matching fragment, including incomplete declarations, before selecting any photos. */
export function mergeStoryPhotoEvidence(stories: FbGraphQLStoryNode[]): StoryPhotoEvidence {
  let merged: StoryPhotoEvidence = { photos: [], status: 'absent', declaredCount: 0 };
  const invalid: StoryPhotoEvidence = { photos: [], status: 'invalid', declaredCount: 0 };
  for (const story of stories) {
    const current = extractStructuredStoryPhotos(story);
    if (current.status === 'absent') continue;
    if (current.status === 'invalid') return invalid;
    if (merged.status === 'absent') { merged = current; continue; }
    if (merged.declaredCount !== current.declaredCount) return invalid;
    if (merged.marketplace && current.marketplace && !sameMarketplaceBinding(merged.marketplace, current.marketplace)) return invalid;
    const [shorter, longer] = merged.photos.length <= current.photos.length ? [merged, current] : [current, merged];
    if (!shorter.photos.every((photo, index) => photo.anchorId === longer.photos[index]?.anchorId)) return invalid;
    const marketplace = merged.marketplace ?? current.marketplace;
    merged = longer.status === 'partial' && marketplace ? { ...longer, marketplace } : longer;
  }
  return merged;
}

/** All explicit group/post identities must agree, and at least one must prove the target. */
export function storiesMatchFacebookPost(stories: FbGraphQLStoryNode[], expected: { groupId: string; postId: string }): boolean {
  const identities = stories.flatMap(storyPostIdentities);
  return identities.length > 0 && identities.every(id => id.postId === expected.postId && facebookGroupMatches(id.groupId, expected.groupId))
    && stories.every(story => storyNumericPostIds(story).every(id => id === expected.postId));
}

/** Require an actual numeric post ID and explicit source permalink; never synthesize one as proof. */
export function extractVerifiedStoryEvidence(json: unknown, postUrl: string): StoryPhotoEvidence | null {
  const expected = facebookPostIdentity(postUrl);
  if (!expected) return null;
  const stories = extractStoriesFromGraphQL(json).filter(story => story.__typename === 'Story' && (
    storyNumericPostIds(story).includes(expected.postId) || storyPostIdentities(story).some(id =>
      id.postId === expected.postId && facebookGroupMatches(id.groupId, expected.groupId))));
  if (!stories.some(story => storyNumericPostIds(story).includes(expected.postId))) return null;
  if (!storiesMatchFacebookPost(stories, expected)) return null;
  return mergeStoryPhotoEvidence(stories);
}

export function extractVerifiedStoryGallery(json: unknown, postUrl: string, expectedCount: number, allowPartial = false): VerifiedFacebookPhoto[] | null {
  if (!Number.isSafeInteger(expectedCount) || expectedCount < 1 || expectedCount > 50) return null;
  const evidence = extractVerifiedStoryEvidence(json, postUrl);
  if (!evidence || (evidence.status !== 'complete' && !(allowPartial && evidence.status === 'partial')) || evidence.photos.length !== expectedCount) return null;
  return evidence.photos;
}

interface MarketplacePhoto {
  __typename?: string;
  id?: string;
  image?: { uri?: string };
  photo_image?: { uri?: string };
  viewer_image?: { uri?: string };
}

/** Only the exact Marketplace detail target's listing_photos belongs to this album. */
export function extractVerifiedMarketplaceGallery(
  json: unknown, binding: MarketplaceGalleryBinding, expectedCount: number, prefix: string[],
): VerifiedFacebookPhoto[] | null {
  if (!validMarketplaceBinding(binding) || !Number.isSafeInteger(expectedCount) || expectedCount < 1 || expectedCount > 50 ||
      !prefix.length || prefix.length > expectedCount) return null;
  const visited = new Set<unknown>();
  let productVerified = false;
  let valid = true;
  let gallery: VerifiedFacebookPhoto[] | null = null;

  function walk(value: unknown): void {
    if (!valid || !value || typeof value !== 'object' || visited.has(value)) return;
    visited.add(value);
    const obj = value as Record<string, unknown>;
    const viewer = obj.viewer as { marketplace_product_details_page?: { target?: {
      __typename?: string; id?: string; product_item?: { id?: string }; listing_photos?: MarketplacePhoto[];
    } } } | undefined;
    const target = viewer?.marketplace_product_details_page?.target;
    if (target) {
      if (target.__typename !== 'GroupCommerceProductItem' || target.id !== binding.targetId) { valid = false; return; }
      if (target.product_item?.id !== undefined) {
        if (target.product_item.id !== binding.productId) { valid = false; return; }
        productVerified = true;
      }
      if (target.listing_photos !== undefined) {
        if (!Array.isArray(target.listing_photos) || target.listing_photos.length !== expectedCount) { valid = false; return; }
        const photos: VerifiedFacebookPhoto[] = [];
        const ids = new Set<string>();
        for (const media of target.listing_photos) {
          const id = media?.id;
          const sourceUrl = [media?.image?.uri, media?.photo_image?.uri, media?.viewer_image?.uri]
            .map(uri => typeof uri === 'string' ? trustedCdnUrl(uri) : null).find(Boolean);
          if (media?.__typename !== 'Photo' || typeof id !== 'string' || !/^\d+$/.test(id) || ids.has(id) || !sourceUrl) {
            valid = false;
            return;
          }
          ids.add(id);
          photos.push({ anchorId: id, sourceUrl });
        }
        if (!prefix.every((id, index) => photos[index]?.anchorId === id) ||
            (gallery && !gallery.every((photo, index) => photo.anchorId === photos[index]?.anchorId))) {
          valid = false;
          return;
        }
        gallery = photos;
      }
    }
    for (const child of Object.values(obj)) walk(child);
  }
  walk(json);
  return valid && productVerified ? gallery : null;
}
