/**
 * Facebook Groups Real Estate Scraper — GraphQL API Interception Architecture
 *
 * Architecture:
 *  - STRICT LAW: Automated headless password entry or console credential passing to Facebook
 *    is prohibited (triggers instant checkpoints/blocks). Authentication must be performed
 *    visually by a human with the local headed fb:login command.
 *  - Connects directly from the local scraper host.
 *  - Uses pinned Camoufox with saved session cookies (`./data/fb_session.json`).
 *  - Navigates to targeted Facebook Groups (e.g., Siem Reap real estate & rental groups).
 *  - Intercepts internal GraphQL API responses (`/api/graphql/`) via `page.on('response')`.
 *  - Recursively extracts full un-truncated post text, direct photo URLs, and timestamps from Relay Comet nodes.
 *  - Emulates human-like scrolling behavior with randomized delays to trigger React GraphQL pagination.
 *  - Feeds extracted data through `extractor.ts` heuristics/LLM to structure price, location, bedrooms, etc.
 *  - Ingests clean listings into the canonical source pipeline with automatic deduplication.
 */

import path from 'path';
import fs from 'fs';
import type { BrowserContext, Page } from 'playwright';
import { launchCamoufox, type CamoufoxBrowser } from './camoufox-server';
import type { RawListing } from './schemas';
import { runMigrations } from '../../database/migrate';
import type { AppContainer } from '../../container';
import { createContainer } from '../../container';
import { env } from '../../config/env';
import { attachTrafficGuard } from './traffic-guard';
import { extractStoriesFromGraphQL, parseFacebookJson, extractEmbeddedFacebookJson, extractStructuredStoryPhotos, storyPostIdentities, storyPostPermalinks, storyNumericPostIds, storiesMatchFacebookPost, mergeStoryPhotoEvidence, type StoryPhotoEvidence } from './facebook-story-media';
export { extractStoriesFromGraphQL } from './facebook-story-media';
import { facebookPostIdentity } from './facebook-og-media-refresh';
import {
  FB_SESSION_PATH,
  acquireFacebookRuntimeLock,
  blockFacebookAutomation,
  detectFacebookChallenge,
  getAuthenticatedFacebookAccountId,
  loadFacebookSafetyState,
  assertFacebookLocalHost,
} from './fb-runtime';
import { FB_GROUPS, type CityKey, type PropertyCategory } from '../../config/settings';
import { loadGroupState, saveGroupState, type FBGroupState } from './fb-state';
import { parseFormattedPrice, extractCommerceAttachment, type FetchedFbPost } from './fb-worker';
import {
  extractBedrooms,
  extractBathrooms,
  extractCategory,
  extractDeposit,
  extractHasPool,
  extractListingWithLLM,
  extractListingsBatchWithLLM,
  extractLocation,
  extractMinLease,
  extractPrice,
  extractPropertyType,
  extractType,
  categoryFromPropertyType,
  isExcessiveKhmer,
  type LLMExtractedListing,
} from './extractor';
import { cleanPhotoUrls, extractDirectContacts, formatDomesticPhone } from './normalizer';
import type { ListingExtractionObserver, ListingRetryObserver } from './canonical-listing-extractor';
import { isNonRealEstateSpam } from './spam-detector';
import { findCanonicalLocation } from '../../config/locations';
import { submitFacebookListings, flushConfiguredFacebookOutbox } from './facebook-outbox';
import { automaticMediaCaptureRequest, captureFacebookPostMedia, selectMediaCaptureRequests, type MediaCaptureRequest } from './facebook-gallery-media';
import { flushFacebookMediaOutbox, queueFacebookMedia } from './facebook-media-outbox';
import { installLegacyPropertiesWriteGuard } from '../../database/legacy-write-guard';
import { resolvePropertyMapFromText } from './source-map-location';
import { factualListingFallback } from './listing-editorial';

export { FB_SESSION_PATH } from './fb-runtime';
export const BROWSER_CACHE_DIR = path.join(process.cwd(), 'data', 'browser_cache');
// ^ legacy constant retained for external imports; Playwright persistent-context
// disk caching is gone — Playwright cannot serve a persistent context over the
// Camoufox websocket endpoint, so each run starts with a cold HTTP cache.
export const SCRAPER_STATE_PATH = path.join(process.cwd(), 'data', 'scraper_state.json');
const FB_MEDIA_OUTBOX_DIR = path.join(process.cwd(), 'data', 'fb_media_outbox');

export interface ScraperState {
  fbGroupCursor: number;
  lastCycleAt?: string;
}

export function loadScraperState(statePath = SCRAPER_STATE_PATH): ScraperState {
  try {
    if (fs.existsSync(statePath)) {
      const data = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
      if (typeof data.fbGroupCursor === 'number') {
        return data;
      }
    }
  } catch (err) {
    console.warn('⚠️ Failed to read scraper_state.json, starting from cursor 0:', err);
  }
  return { fbGroupCursor: 0 };
}

export function saveScraperState(state: ScraperState, statePath = SCRAPER_STATE_PATH): void {
  try {
    const dir = path.dirname(statePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf-8');
  } catch (err) {
    console.warn('⚠️ Failed to save scraper_state.json:', err);
  }
}

export function getNextGroupBatch(
  allTargets: readonly FBGroupTarget[],
  batchSize: number = env.FB_GROUPS_PER_CYCLE ?? 5,
  statePath = SCRAPER_STATE_PATH,
): { batch: FBGroupTarget[]; nextCursor: number } {
  if (allTargets.length === 0) return { batch: [], nextCursor: 0 };
  const state = loadScraperState(statePath);
  const cursor = ((state.fbGroupCursor % allTargets.length) + allTargets.length) % allTargets.length;
  const batch: FBGroupTarget[] = [];

  const count = Math.min(batchSize, allTargets.length);
  for (let i = 0; i < count; i++) {
    const idx = (cursor + i) % allTargets.length;
    batch.push(allTargets[idx]!);
  }

  const nextCursor = (cursor + count) % allTargets.length;
  saveScraperState({
    fbGroupCursor: nextCursor,
    lastCycleAt: new Date().toISOString(),
  }, statePath);

  return { batch, nextCursor };
}

/** In-Memory translation retry queue for posts with low-quality translation (>10% Khmer) */
export interface TranslationRetryItem {
  id: string;
  text: string;
  retries: number;
  target?: FBGroupTarget;
  postUrl?: string;
  photos?: string[];
  rawDate?: string;
}

export const MAX_TRANSLATION_RETRY_QUEUE_SIZE = 20;
export const translationRetryQueue: TranslationRetryItem[] = [];

export class FacebookSessionExpiredError extends Error {
  constructor(message = 'Facebook session expired or blocked') {
    super(message);
    this.name = 'FacebookSessionExpiredError';
  }
}

// ─── Target Group Definitions ─────────────────────────────────────────────────

export interface FBGroupTarget {
  name: string;
  url: string;
  city: CityKey;
  defaultCategory?: PropertyCategory;
}

/** One canonical entry point shared by the normal scraper and feed re-parser. */
export { ingestFacebookGroupListings } from './facebook-ingestion';

export const FB_GROUP_TARGETS: FBGroupTarget[] = FB_GROUPS
  .filter((group) => group.city === 'siem_reap')
  .map((group) => ({
    name: group.name,
    url: group.url,
    city: group.city,
    defaultCategory: group.defaultCategory,
  }));

// ─── Helpers & Anti-Bot Human Simulation ──────────────────────────────────────

function sleepRandom(minMs: number, maxMs: number): Promise<void> {
  const ms = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function shuffleArray<T>(items: readonly T[]): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j]!, arr[i]!];
  }
  return arr;
}

// NOTE: no UA/viewport randomization here on purpose — Camoufox owns the
// fingerprint (pinned preset in data/fb_device.json); client-side overrides
// would desync navigator.* from the spoofed WebGL/fonts/screen values.

async function simulateHumanMouseMove(page: Page): Promise<void> {
  try {
    const x = Math.floor(Math.random() * 700) + 150;
    const y = Math.floor(Math.random() * 450) + 150;
    await page.mouse.move(x, y, { steps: Math.floor(Math.random() * 7) + 3 });
  } catch {
    // ignore
  }
}

async function simulateHumanScroll(page: Page): Promise<void> {
  // 15% chance of small reverse scroll up (mimics re-reading or re-checking a listing)
  if (Math.random() < 0.15) {
    const upDist = -(Math.floor(Math.random() * 180) + 80);
    await page.evaluate((top) => {
      const win = globalThis as unknown as { scrollBy: (opt: { top: number; behavior: string }) => void };
      if (typeof win.scrollBy === 'function') win.scrollBy({ top, behavior: 'smooth' });
    }, upDist);
    await sleepRandom(700, 1500);
  }

  // Downward scroll with variable distance
  const downDist = Math.floor(Math.random() * 380) + 380;
  await page.evaluate((top) => {
    const win = globalThis as unknown as { scrollBy: (opt: { top: number; behavior: string }) => void };
    if (typeof win.scrollBy === 'function') win.scrollBy({ top, behavior: 'smooth' });
  }, downDist);
}

/**
 * Strips tracking parameters from Facebook URLs.
 */
export function cleanFacebookUrl(rawUrl: string): string {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    // Standardize desktop web.facebook.com to www.facebook.com so mobile browsers open it natively
    if (parsed.hostname === 'web.facebook.com' || parsed.hostname === 'm.facebook.com') {
      parsed.hostname = 'www.facebook.com';
    }
    const trackingParams = ['__cft__', '__tn__', 'ref', 'extid', 'mibextid', 'rdid'];
    trackingParams.forEach((param) => {
      Array.from(parsed.searchParams.keys()).forEach((key) => {
        if (key.startsWith(param)) {
          parsed.searchParams.delete(key);
        }
      });
    });
    const query = parsed.searchParams.toString();
    return query ? `${parsed.origin}${parsed.pathname}?${query}` : `${parsed.origin}${parsed.pathname}`;
  } catch {
    return (rawUrl.split('?')[0] || rawUrl).replace('web.facebook.com', 'www.facebook.com');
  }
}

/** Extracts phone numbers from raw text using Cambodia phone regex */
export function extractPhoneFromText(text: string): string | undefined {
  const m = /(?:\+?855[\d\s-]{7,12}|0\d{1,2}[\s-]?\d{3}[\s-]?\d{3,4})/.exec(text);
  return m?.[0]?.trim();
}

/** Parses raw Facebook post content into a structured RawListing via LLM or heuristics fallback */
export async function parseFacebookPostText(
  text: string,
  target: FBGroupTarget,
  postUrl: string,
  photos: string[] = [],
  rawDate?: string,
  precomputedLlm?: LLMExtractedListing | null,
  commerce?: { priceText: string; locationText: string },
  facebookPostId?: string,
): Promise<RawListing | null> {
  // 0. Pre-filter spam before calling LLM (saves AI quotas)
  const spamCheck = isNonRealEstateSpam(text.slice(0, 100), text);
  if (spamCheck.isSpam) {
    console.log(`  ⏩ [Skipped - Spam] ${spamCheck.reason}`);
    return null;
  }

  // 1. Try LLM extraction (use precomputed from batch or call single LLM)
  const llm = precomputedLlm !== undefined ? precomputedLlm : await extractListingWithLLM(text);
  const canonicalFacts = llm?.canonical_facts;
  const reviewStatus: 'approved' | 'pending' = llm?.is_real_estate === true &&
    (!canonicalFacts || (canonicalFacts.price !== null && canonicalFacts.currency !== null)) ? 'approved' : 'pending';
  const reviewReason = reviewStatus === 'pending'
    ? (canonicalFacts && (canonicalFacts.price === null || canonicalFacts.currency === null)
      ? 'Monthly rent or currency unknown'
      : llm?.admission_reason || 'LLM admission decision missing or uncertain')
    : undefined;

  // Ingestion Gateway Filter:
  // If LLM determines this is NOT real estate (e.g. second-hand items, vehicles) OR category is 'land', silently drop/ignore!
  if (llm) {
    if (llm.is_real_estate === false || llm.category === 'land') {
      return null;
    }
    // Translation quality check: discard if >10% Khmer characters in English description
    if (isExcessiveKhmer(llm.description_en)) {
      console.log(`  ⏩ [Skipped - Low Translation Quality] Post description has >10% Khmer`);
      return null;
    }
  }

  // Heuristic land sales detection fallback
  const isLand =
    /\b(?:land for sale|selling land|ដីលក់|ដីអាជីវកម្ម|\$\s*\d+\s*\/\s*m2|\$\s*\d+\s*ក្នុង\s*១\s*ម៉ែត្រការ៉េ)\b/i.test(
      text,
    );
  if (isLand && (!llm || llm.category === null)) {
    return null;
  }

  // 2. Extract values combining LLM results with heuristic fallbacks
  const priceResult = extractPrice(text);
  const priceInDollars =
    llm?.price != null ? llm.price : canonicalFacts ? undefined : priceResult ? priceResult.amountCents / 100 : undefined;
  const currency = llm?.currency ?? priceResult?.currency ?? 'USD';

  const bedrooms =
    llm?.bedrooms !== undefined && llm.bedrooms !== null
      ? llm.bedrooms
      : canonicalFacts ? undefined : extractBedrooms(text) ?? undefined;
  const bathrooms =
    llm?.bathrooms !== undefined && llm.bathrooms !== null
      ? llm.bathrooms
      : canonicalFacts ? undefined : extractBathrooms(text) ?? undefined;

  let category: PropertyCategory = target.defaultCategory ?? 'house';
  if (llm?.category && ['apartment', 'house', 'room', 'hotel'].includes(llm.category)) {
    category = llm.category as PropertyCategory;
  } else {
    const heuristicCat = canonicalFacts ? null : extractCategory(text);
    if (heuristicCat) category = heuristicCat;
  }

  // property_type (Condo/Apartment/Studio/Room/Private Villa/Private House/Flat
  // House/Hotel Room) is a more reliable signal than the LLM's own loose `category`
  // field or the group's default category. Whenever we know the property_type,
  // derive `category` from it so self-contained studios/condos/apartments never
  // end up bucketed as "room" (and vice-versa).
  const propertyType = llm?.property_type ?? (canonicalFacts ? undefined : extractPropertyType(text, category)) ?? undefined;
  const derivedCategory = categoryFromPropertyType(propertyType);
  if (derivedCategory) category = derivedCategory;

  const hasPool = llm?.has_pool != null ? llm.has_pool : canonicalFacts ? null : extractHasPool(text);
  const minLease = llm?.min_lease ?? (canonicalFacts ? undefined : extractMinLease(text)) ?? undefined;
  const depositCents = extractDeposit(text, priceResult?.amountCents);
  const depositInDollars =
    llm?.deposit_amount != null ? llm.deposit_amount
    : canonicalFacts ? undefined
    : llm?.deposit_months != null && priceInDollars != null
      ? llm.deposit_months * priceInDollars
      : depositCents ? depositCents / 100 : undefined;

  // The Facebook group is single-city and assigned at scrape time, so we default
  // to trusting it. The regex heuristic fallback (extractLocation) stays
  // RESTRICTED to that city — it does a dumb substring search over the whole
  // text and would happily match a marketing comparison like "cheaper than
  // BKK1" or "closer than Phnom Penh", flipping the city on a false signal.
  const locationResult = canonicalFacts ? null : extractLocation(text, target.city);
  const location = llm?.location || locationResult?.location || undefined;
  let city = target.city;

  // However, the LLM's dedicated `location` field is NOT a dumb substring
  // search — it is explicitly instructed to extract ONLY the actual physical
  // sangkat/district and to put promotional "near X" / comparison text into
  // `marketing_landmarks` instead. So if the LLM confidently names a SPECIFIC
  // sangkat that only exists in the other city, that is real signal (a post
  // genuinely cross-posted into the wrong-city group), not a marketing flip.
  // Only ever trust llm.location for this — never the unrestricted heuristic.
  if (llm?.location) {
    const canonical = findCanonicalLocation(llm.location);
    if (canonical && canonical.city !== city) {
      console.log(
        `  🌍 [City Fix] "${text.slice(0, 40)}" location "${llm.location}" resolves to ${canonical.city}, not group's ${target.city}. Correcting.`,
      );
      city = canonical.city;
    }
  }
  const type = extractType(text) ?? 'rent';
  if (type !== 'rent' || city !== 'siem_reap') return null;
  // Only resolve links explicitly labelled as the property's location in the
  // original post. Nearby-landmark links and AI-generated URLs cannot create a pin.
  const sourceMap = await resolvePropertyMapFromText(text, city);
  const mapsUrl = sourceMap?.mapsUrl;
  const sourceMapUrl = sourceMap?.sourceUrl;
  const directContacts = extractDirectContacts(text);
  const regexPhone = directContacts.phone;
  const aiPhones = (llm?.phone_numbers ?? []).map((p) => formatDomesticPhone(p)).filter(Boolean) as string[];
  const allPhones = [...(regexPhone ? [regexPhone] : []), ...aiPhones];
  const uniquePhones = Array.from(new Set(allPhones));
  const phone = uniquePhones.length > 0 ? uniquePhones.join(' / ') : undefined;
  const telegram_contact = directContacts.telegram;

  const description = llm?.description_en?.trim() || factualListingFallback({
    sourceText: text, propertyType, category, bedrooms, bathrooms,
  });

  // Title: use catchy LLM title (max 5 words) or clean fallback
  let title = llm?.title_en?.trim() || '';
  if (!title) {
    const firstLine = text.split('\n').map((l) => l.trim()).find((l) => l.length > 5);
    title = firstLine ? firstLine.slice(0, 80) : '';
  }
  if (!title) {
    const bedsText = bedrooms ? `${bedrooms}BR ` : '';
    const catText =
      category === 'apartment'
        ? 'Apartment'
        : category === 'hotel'
          ? 'Hotel Room'
          : category === 'room'
            ? 'Room'
            : 'House';
    const locPart = location ? ` in ${location}` : '';
    title = `${bedsText}${catText}${locPart}`;
  }

  const cleanedUrl = cleanFacebookUrl(postUrl);

  return {
    title,
    description,
    price: priceInDollars,
    currency,
    type,
    category: canonicalFacts ? llm?.category ?? undefined : category,
    bedrooms,
    bathrooms,
    deposit: depositInDollars,
    min_lease: minLease,
    has_pool: hasPool,
    location,
    city,
    maps_url: mapsUrl,
    source_map_url: sourceMapUrl,
    latitude: sourceMap?.latitude,
    longitude: sourceMap?.longitude,
    source_url: cleanedUrl,
    url: cleanedUrl,
    facebook_post_id: facebookPostId && /^\d+$/.test(facebookPostId.trim()) ? facebookPostId.trim() : undefined,
    photos: cleanPhotoUrls(photos),
    phone,
    telegram_contact,
    posted_at: parseFacebookRelativeDate(rawDate),
    property_type: propertyType,
    electricity: llm?.electricity ?? undefined,
    water: llm?.water ?? undefined,
    cleaning: llm?.cleaning ?? undefined,
    restrictions: llm?.restrictions ?? undefined,
    pet_friendly: llm?.pet_friendly ?? undefined,
    amenities: llm?.discovered_amenities ?? undefined,
    marketing_landmarks: llm?.marketing_landmarks ?? undefined,
    // Preserve the original post text for debugging / re-parsing, plus the
    // structured "Sell"-format attachment fields (price & declared location).
    raw_text: text,
    price_hint: commerce ? parseFormattedPrice(commerce.priceText)?.amount : undefined,
    price_hint_currency: commerce ? parseFormattedPrice(commerce.priceText)?.currency : undefined,
    commerce_location: commerce?.locationText || undefined,
    review_status: reviewStatus,
    review_reason: reviewReason,
    is_real_estate: llm?.is_real_estate,
    deposit_months: canonicalFacts?.deposit_months ?? undefined,
    listing_facts_json: canonicalFacts ? JSON.stringify(canonicalFacts) : undefined,
  };
}

export function parseFacebookRelativeDate(dateStr?: string, nowMs = Date.now()): string | undefined {
  if (!dateStr) return undefined;
  const s = dateStr.trim().toLowerCase();

  // "5m", "5 min", "5 mins", "5 minutes ago", "5 мин."
  const minMatch = /(\d+)\s*(?:m|min|mins|minute|minutes|мин)/.exec(s);
  if (minMatch) {
    return new Date(nowMs - parseInt(minMatch[1]!, 10) * 60 * 1000).toISOString();
  }

  // "3h", "3 hr", "3 hrs", "3 hours ago", "3 ч."
  const hrMatch = /(\d+)\s*(?:h|hr|hrs|hour|hours|ч)/.exec(s);
  if (hrMatch) {
    return new Date(nowMs - parseInt(hrMatch[1]!, 10) * 3600 * 1000).toISOString();
  }

  // "2d", "2 days ago", "2 дн."
  const dayMatch = /(\d+)\s*(?:d|day|days|дн)/.exec(s);
  if (dayMatch) {
    return new Date(nowMs - parseInt(dayMatch[1]!, 10) * 86400 * 1000).toISOString();
  }

  const d = new Date(dateStr);
  if (!isNaN(d.getTime())) {
    return d.toISOString();
  }

  return undefined;
}

// ─── Facebook GraphQL API Types ───────────────────────────────────────────────

export interface FbGraphQLStoryNode {
  __typename?: string;
  id?: string;
  post_id?: string;
  url?: string;
  creation_time?: number | string;
  message?: { text?: string };
  shareable?: { url?: string; id?: string };
  comet_sections?: {
    context_layout?: {
      story?: {
        comet_sections?: {
          metadata?: Array<{
            story?: {
              creation_time?: number | string;
              url?: string;
            };
          }>;
        };
      };
    };
    content?: {
      story?: {
        message?: { text?: string };
        wwwURL?: string;
        comet_sections?: {
          message_container?: {
            story?: {
              message?: { text?: string };
            };
          };
        };
        attachments?: Array<{
          styles?: {
            attachment?: {
              target?: {
                __typename?: string;
                id?: string;
                product_item?: { id?: string };
              };
              media?: {
                __typename?: string;
                id?: string;
                photo_image?: { uri?: string };
                image?: { uri?: string };
              };
              all_subattachments?: {
                count?: number;
                page_info?: { has_next_page?: boolean };
                nodes?: Array<{
                  media?: {
                    __typename?: string;
                    id?: string;
                    image?: { uri?: string };
                    photo_image?: { uri?: string };
                  };
                }>;
              };
            };
          };
        }>;
      };
    };
    message?: {
      story?: {
        text?: string;
        message?: { text?: string };
      };
    };
  };
  attachments?: Array<unknown>;
  [key: string]: unknown;
}

export interface FbGraphQLEdge {
  node?: FbGraphQLStoryNode;
  cursor?: string;
  [key: string]: unknown;
}

export interface FbGraphQLFeedResponse {
  data?: {
    node?: {
      __typename?: string;
      group_feed?: {
        edges?: FbGraphQLEdge[];
        page_info?: { end_cursor?: string; has_next_page?: boolean };
      };
      [key: string]: unknown;
    };
    viewer?: {
      news_feed?: { edges?: FbGraphQLEdge[] };
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface ParsedFbGraphQLPost {
  id?: string;
  /** Numeric provider post ID, kept separate from composite GraphQL Story IDs. */
  facebookPostId?: string;
  text: string;
  postUrl: string;
  photos: string[];
  photoEvidence?: StoryPhotoEvidence;
  rawDate?: string;
  /** Structured "Sell"-format attachment fields when present in the story. */
  commerce?: { priceText: string; locationText: string };
}

// ─── GraphQL Extraction Engine ────────────────────────────────────────────────

/**
 * Recursively traverses any nested GraphQL response object to discover all Story nodes.
 */


function cleanFbText(rawText: string): string {
  if (!rawText) return '';
  // This feeds the persisted raw_text. GraphQL message content is the source of
  // truth: UI-looking words may be part of real location or amenity sentences.
  return rawText;
}

function isUiNoiseText(t: string): boolean {
  return (
    t.length < 5 ||
    t === 'Like' ||
    t === 'Comment' ||
    t === 'Share' ||
    t.startsWith('http') ||
    t === 'Public group' ||
    t === 'Visible to anyone'
  );
}

/**
 * Extracts complete un-truncated post text from a Story node.
 */
export function extractTextFromStory(node: FbGraphQLStoryNode): string {
  // 1. Check known high-priority Comet paths
  const cometContent = node.comet_sections?.content?.story;
  if (cometContent?.message?.text) {
    return cleanFbText(cometContent.message.text);
  }

  const messageContainer = cometContent?.comet_sections?.message_container?.story;
  if (messageContainer?.message?.text) {
    return cleanFbText(messageContainer.message.text);
  }

  const cometMessage = node.comet_sections?.message?.story;
  if (cometMessage?.text) {
    return cleanFbText(cometMessage.text);
  }
  if (cometMessage?.message?.text) {
    return cleanFbText(cometMessage.message.text);
  }

  if (node.message?.text) {
    return cleanFbText(node.message.text);
  }

  // 2. Fallback: search recursively inside comet_sections for any message text
  let bestText = '';
  function findText(curr: unknown): void {
    if (!curr || typeof curr !== 'object' || bestText.length > 50) return;
    const o = curr as Record<string, unknown>;
    if (typeof o.text === 'string' && o.text.length > bestText.length) {
      const t = o.text.trim();
      if (!isUiNoiseText(t)) {
        bestText = t;
      }
    }
    for (const val of Object.values(o)) {
      findText(val);
    }
  }

  if (node.comet_sections) {
    findText(node.comet_sections);
  }

  return cleanFbText(bestText);
}

/**
 * Extracts high-resolution direct photo URLs from a Story node.
 */
export function extractPhotosFromStory(node: FbGraphQLStoryNode): string[] {
  return extractStructuredStoryPhotos(node).photos.map(photo => photo.sourceUrl);
}

/**
 * Extracts the permalink URL for a Story node.
 */
export function extractUrlFromStory(node: FbGraphQLStoryNode, targetGroupUrl: string): string {
  // 1. Direct url property
  if (node.url) return cleanFacebookUrl(node.url);

  // 2. Metadata array in context layout
  const metadata = node.comet_sections?.context_layout?.story?.comet_sections?.metadata;
  if (Array.isArray(metadata)) {
    for (const meta of metadata) {
      if (meta.story?.url) return cleanFacebookUrl(meta.story.url);
    }
  }

  // 3. wwwURL in content story
  const wwwURL = node.comet_sections?.content?.story?.wwwURL;
  if (wwwURL) return cleanFacebookUrl(wwwURL);

  // 4. Shareable URL
  if (node.shareable?.url) return cleanFacebookUrl(node.shareable.url);

  // 5. Construct URL from Post ID if available
  const postId =
    node.post_id || (typeof node.id === 'string' && /^\d+$/.test(node.id) ? node.id : undefined);
  if (postId) {
    const baseGroup =
      targetGroupUrl.split('?')[0]?.replace(/\/$/, '') || 'https://www.facebook.com/groups';
    return `${baseGroup}/posts/${postId}/`;
  }

  return '';
}

/**
 * Extracts the publication date string from a Story node.
 */
export function extractDateFromStory(node: FbGraphQLStoryNode): string | undefined {
  // 1. Creation time (epoch seconds or milliseconds)
  const ct = node.creation_time;
  if (typeof ct === 'number' && ct > 0) {
    const ms = ct > 1e11 ? ct : ct * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof ct === 'string' && /^\d+$/.test(ct)) {
    const num = parseInt(ct, 10);
    const ms = num > 1e11 ? num : num * 1000;
    return new Date(ms).toISOString();
  }

  // 2. Metadata creation_time
  const metadata = node.comet_sections?.context_layout?.story?.comet_sections?.metadata;
  if (Array.isArray(metadata)) {
    for (const meta of metadata) {
      const metaCt = meta.story?.creation_time;
      if (typeof metaCt === 'number' && metaCt > 0) {
        const ms = metaCt > 1e11 ? metaCt : metaCt * 1000;
        return new Date(ms).toISOString();
      }
    }
  }

  return undefined;
}

/**
 * Extracts and maps all real estate candidate posts from a Facebook GraphQL response JSON.
 */
export function extractPostsFromFbGraphQL(
  json: unknown,
  targetGroupUrl: string,
): ParsedFbGraphQLPost[] {
  const group = facebookPostIdentity(targetGroupUrl.split('?')[0]!.replace(/\/$/, '') + '/posts/1/');
  if (!group) return [];
  const grouped = new Map<string, FbGraphQLStoryNode[]>();
  for (const story of extractStoriesFromGraphQL(json)) {
    const stablePostId = storyNumericPostIds(story)[0];
    const postId = stablePostId ?? storyPostIdentities(story)[0]?.postId;
    if (!postId) continue;
    const fragments = grouped.get(postId) ?? [];
    fragments.push(story);
    grouped.set(postId, fragments);
  }
  const results: ParsedFbGraphQLPost[] = [];
  for (const [postId, fragments] of grouped) {
    if (!storiesMatchFacebookPost(fragments, { groupId: group.groupId, postId })) continue;
    const textStory = fragments.find(story => extractTextFromStory(story).length >= 25);
    if (!textStory) continue;
    const photoEvidence = mergeStoryPhotoEvidence(fragments);
    const textPostId = storyNumericPostIds(textStory)[0];
    const stablePostId = textPostId ?? fragments.flatMap(storyNumericPostIds)[0];
    const verifiedPermalink = !textPostId && stablePostId ? fragments.flatMap(storyPostPermalinks)[0] : undefined;
    results.push({
      id: stablePostId ?? textStory.post_id ?? textStory.id,
      facebookPostId: stablePostId,
      text: extractTextFromStory(textStory),
      postUrl: verifiedPermalink ? cleanFacebookUrl(verifiedPermalink) : extractUrlFromStory(textStory, targetGroupUrl),
      photos: photoEvidence.status === 'invalid' ? [] : photoEvidence.photos.map(photo => photo.sourceUrl),
      photoEvidence,
      rawDate: extractDateFromStory(textStory),
      commerce: extractCommerceAttachment(textStory) ?? undefined,
    });
  }
  return results;
}

// ─── Group Scraper ────────────────────────────────────────────────────────────


function updateRecentIds(state: FBGroupState, extractedIds: string[]) {
    const all = [...extractedIds, ...state.recentPostIds];
    const unique = Array.from(new Set(all));
    state.recentPostIds = unique.slice(0, 50);
}

function updateAdaptiveInterval(state: FBGroupState, newPostsCount: number) {
    if (newPostsCount > 0) {
        state.currentIntervalMs = 5 * 60 * 1000;
    } else {
        const next = state.currentIntervalMs * 2;
        state.currentIntervalMs = Math.min(next, 4 * 60 * 60 * 1000);
    }
}

/**
 * Opens a group feed in the authenticated Camoufox context, intercepts
 * Facebook's OWN GraphQL responses while scrolling, and returns fully parsed
 * posts (text/photos/rawDate/commerce). Passive capture only — the script
 * never issues GraphQL requests itself; scrolling just triggers Facebook's
 * normal pagination.
 */
async function collectGroupFeedPosts(
    context: BrowserContext,
    target: FBGroupTarget,
    maxScrolls: number,
): Promise<ParsedFbGraphQLPost[]> {
    const page = await context.newPage();
    const fragments: FbGraphQLStoryNode[] = [];
    function acceptJson(json: unknown): void {
        fragments.push(...extractStoriesFromGraphQL(json));
    }

    page.on('response', async (resp) => {
        if (!resp.url().includes('/api/graphql')) return;
        try {
            for (const json of parseFacebookJson(await resp.text())) acceptJson(json);
        } catch {
            // Body unavailable (aborted/navigated away).
        }
    });

    try {
        await attachTrafficGuard(page);
        await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await sleepRandom(3000, 5000);

        const currentUrl = page.url();
        const challengeReason = await detectFacebookChallenge(page);
        if (challengeReason) {
            throw new FacebookSessionExpiredError(`${challengeReason}: ${currentUrl}`);
        }

        for (const json of extractEmbeddedFacebookJson(await page.content())) acceptJson(json);

        const closeButtons = page.locator(
            'div[role="dialog"] div[role="button"][aria-label="Close"], [aria-label="Decline optional cookies"], [data-testid="cookie-policy-manage-dialog-accept-button"]',
        );
        if ((await closeButtons.count()) > 0) {
            await closeButtons.first().click().catch(() => {});
            await sleepRandom(1000, 2000);
        }

        for (let scroll = 0; scroll < maxScrolls; scroll++) {
            await simulateHumanMouseMove(page);
            await simulateHumanScroll(page);
            await sleepRandom(2500, 4500);

            if (Math.random() < 0.1) {
                await sleepRandom(5000, 8000);
            }
        }

        // Let in-flight response handlers finish reading the last bodies.
        await page.waitForTimeout(1200);
        return extractPostsFromFbGraphQL(fragments, target.url);
    } finally {
        await page.close().catch(() => {});
    }
}

export interface ScrapeGroupResult {
  listings: RawListing[];
  automaticMediaRequests?: MediaCaptureRequest[];
  wireBytes: number;
  cachedHits: number;
  networkHits: number;
  progress?: { groupId: string; processedIds: string[]; freshCount: number };
}

/** Advance adaptive seen-state only after local DB ingest or durable Mac outbox enqueue. */
export function commitFacebookGroupProgress(progress: NonNullable<ScrapeGroupResult['progress']>): void {
  const state = loadGroupState(progress.groupId);
  updateRecentIds(state, progress.processedIds);
  updateAdaptiveInterval(state, progress.freshCount);
  state.lastCheckedAt = Date.now();
  saveGroupState(progress.groupId, state);
}

export async function scrapeFacebookGroup(
  context: BrowserContext | null,
  target: FBGroupTarget,
  maxPosts = 10,
  _container?: AppContainer,
  maxScrolls = 3,
  mediaPilot = false,
): Promise<ScrapeGroupResult> {
    const groupId = target.url.match(/groups\/([^/?]+)/)?.[1] || "unknown";
    const state = loadGroupState(groupId);

    console.log(`\n🔎 [Adaptive FB] ${target.name}`);

    const timeSinceLast = Date.now() - state.lastCheckedAt;
    if (timeSinceLast < state.currentIntervalMs) {
        console.log(`   Skipping. Next check in ${Math.round((state.currentIntervalMs - timeSinceLast)/60000)}m.`);
        return { listings: [], wireBytes: 0, cachedHits: 0, networkHits: 0 };
    }
    if (!context) {
        console.log(`   No context available, skipping.`);
        return { listings: [], wireBytes: 0, cachedHits: 0, networkHits: 0 };
    }

    // Feed interception replaces the old DOM-link discovery + anonymous
    // permalink fetch (fetchPostTextAnonymous), which Facebook login-walls.
    // One scrolled page load yields complete posts straight from GraphQL.
    const intercepted = await collectGroupFeedPosts(context, target, maxScrolls);

    // Canonical source rediscovery is recorded by ingestBatch below. The feed
    // no longer updates legacy properties as a side effect of scraping.

    const fresh = intercepted.filter(
        (p) => !state.recentPostIds.includes(p.id ?? p.postUrl ?? ''),
    );
    const batch = fresh.slice(0, maxPosts);
    console.log(
        `   Feed returned ${intercepted.length} posts (${fresh.length} new, processing ${batch.length}).`,
    );

    // LLM micro-batching + per-post merge — same as before.
    const fetched: FetchedFbPost[] = batch.map((p) => ({
        postUrl: p.postUrl,
        text: p.text,
        photos: p.photos ?? [],
        commerce: p.commerce,
    }));
    const llmResults = env.FB_INGEST_URL ? new Map<number, LLMExtractedListing>() : await batchExtractFbPosts(fetched);

    const listings: RawListing[] = [];
    const automaticMediaRequests: MediaCaptureRequest[] = [];
    const processedIds: string[] = [];
    for (let i = 0; i < batch.length; i++) {
        const post = batch[i]!;
        const precomputedLlm = llmResults.has(i) ? llmResults.get(i)! : null;
        try {
            const listing = precomputedLlm === null && !isNonRealEstateSpam(post.text.slice(0, 100), post.text).isSpam
                ? {
                    raw_text: post.text, city: target.city,
                    source_url: cleanFacebookUrl(post.postUrl), url: cleanFacebookUrl(post.postUrl),
                    facebook_post_id: post.facebookPostId, photos: cleanPhotoUrls(post.photos ?? []),
                    posted_at: parseFacebookRelativeDate(post.rawDate),
                    price_hint: post.commerce ? parseFormattedPrice(post.commerce.priceText)?.amount : undefined,
                    price_hint_currency: post.commerce ? parseFormattedPrice(post.commerce.priceText)?.currency : undefined,
                    commerce_location: post.commerce?.locationText,
                    review_status: "pending" as const, review_reason: "LLM extraction unavailable",
                } : await parseFacebookPostText(
                post.text,
                target,
                post.postUrl,
                post.photos ?? [],
                post.rawDate,
                precomputedLlm,
                post.commerce,
                post.facebookPostId,
            );
            if (listing) {
                listings.push(listing);
                const request = automaticMediaCaptureRequest(post.postUrl, post.facebookPostId, post.photoEvidence);
                if (request) automaticMediaRequests.push(request);
                if (mediaPilot) {
                    const identity = facebookPostIdentity(post.postUrl);
                    const evidence = post.photoEvidence;
                    console.log(`   📷 Feed media: post=${identity?.postId ?? 'unresolved'}, matchingNumericId=${Boolean(identity && identity.postId === post.facebookPostId)}, status=${evidence?.status ?? 'missing'}, declared=${evidence?.declaredCount ?? 0}, observed=${evidence?.photos.length ?? 0}, eligible=${Boolean(request)}`);
                }
            }
            const postId = post.id ?? post.postUrl;
            if (postId) processedIds.push(postId);
        } catch (err: unknown) {
            console.warn(`   ⚠️ Failed to parse post ${post.postUrl}:`, err instanceof Error ? err.message : String(err));
        }
    }

    return {
        listings,
        automaticMediaRequests,
        wireBytes: 0,
        cachedHits: 0,
        networkHits: intercepted.length,
        progress: { groupId, processedIds, freshCount: fresh.length },
    };
}

/** Number of posts sent per Gemini request — balances token cost vs. per-item accuracy. */
const FB_LLM_BATCH_SIZE = 6;

/**
 * Batches fetched Facebook post texts through `extractListingsBatchWithLLM` in
 * groups of `FB_LLM_BATCH_SIZE` to conserve Gemini quota (mirrors the batching
 * pattern used by `khmer24.scraper.ts` and `scripts/reparse-listings.ts`).
 * Obvious spam is pre-filtered before spending any quota on it. Returns a map
 * keyed by the post's index in `fetched`; callers should treat a missing key
 * as "no LLM data for this post" and fall back to heuristics-only extraction
 * (via `parseFacebookPostText`'s existing regex fallbacks) rather than firing
 * an extra single-post LLM call.
 */
export async function batchExtractFbPosts(fetched: FetchedFbPost[], onAttempt?: ListingExtractionObserver, onRetry?: ListingRetryObserver): Promise<Map<number, LLMExtractedListing>> {
  const results = new Map<number, LLMExtractedListing>();
  if (fetched.length === 0) return results;

  const candidateIndices: number[] = [];
  fetched.forEach((post, idx) => {
    const spamCheck = isNonRealEstateSpam(post.text.slice(0, 100), post.text);
    if (spamCheck.isSpam) {
      console.log(`   ⏩ [Skipped - Spam] ${spamCheck.reason}`);
      return;
    }
    candidateIndices.push(idx);
  });

  for (let i = 0; i < candidateIndices.length; i += FB_LLM_BATCH_SIZE) {
    const chunkIndices = candidateIndices.slice(i, i + FB_LLM_BATCH_SIZE);
    const batchInput = chunkIndices.map((idx) => ({ id: idx, text: fetched[idx]!.text }));

    console.log(
      `   🚀 [AI Batch ${Math.floor(i / FB_LLM_BATCH_SIZE) + 1}/${Math.ceil(candidateIndices.length / FB_LLM_BATCH_SIZE)}] Rewriting ${batchInput.length} posts with Gemini...`,
    );
    try {
      const batchResult = await extractListingsBatchWithLLM(batchInput, `Source: Facebook group post. Only free-form author text is available; no required platform form fields can corroborate bedrooms, baths, price or facilities. Derive each value from the post itself. If several offers are advertised together, do not combine their attributes into one fictitious unit.`, onAttempt, onRetry);
      for (const [id, llm] of batchResult) {
        results.set(Number(id), llm);
      }
    } catch (err: unknown) {
      console.warn(`   ⚠️ [AI Batch] Failed, remaining posts in this chunk fall back to heuristics: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return results;
}
export async function reparseFacebookViaGroupFeed(
  containerInstance?: AppContainer,
  options: {
    maxScrollsPerGroup?: number;
    targets?: FBGroupTarget[];
  } = {},
): Promise<{
  totalChecked: number;
  totalUpdated: number;
  totalInserted: number;
  errors: number;
}> {
  assertFacebookLocalHost();
  if (env.FB_INGEST_URL) throw new Error('Facebook feed reparse against local SQLite is disabled in remote ingest mode');
  console.log('═══════════════════════════════════════════════════════════════');
  console.log('🌐 Facebook Feed-Based Safe Re-Parser (GraphQL + Stealth)');
  console.log('═══════════════════════════════════════════════════════════════');

  const container = containerInstance ?? createContainer();
  runMigrations(container.db);
  installLegacyPropertiesWriteGuard(container.db);

  if (!fs.existsSync(FB_SESSION_PATH)) {
    console.error('❌ Cannot run Facebook re-parser without active data/fb_session.json.');
    return { totalChecked: 0, totalUpdated: 0, totalInserted: 0, errors: 1 };
  }

  const safetyState = loadFacebookSafetyState();
  if (safetyState.status === 'blocked') {
    console.error(`⛔ Facebook automation is safety-locked: ${safetyState.reason ?? 'manual login required'}`);
    return { totalChecked: 0, totalUpdated: 0, totalInserted: 0, errors: 0 };
  }

  console.log('🏠 Direct connection enabled.');

  let totalChecked = 0;
  let totalUpdated = 0;
  let totalInserted = 0;
  let errors = 0;

  const releaseLock = acquireFacebookRuntimeLock('scrape');
  let camoufox: CamoufoxBrowser;
  let context: BrowserContext;
  try {
    camoufox = await launchCamoufox({ headless: true });
    try {
      context = await camoufox.browser.newContext({ storageState: FB_SESSION_PATH });
    } catch (error) {
      await camoufox.close().catch(() => {});
      throw error;
    }
  } catch (error) {
    releaseLock();
    throw error;
  }

  const accountId = await getAuthenticatedFacebookAccountId(context);
  if (!accountId) {
    await context.close().catch(() => {});
    await camoufox.close().catch(() => {});
    releaseLock();
    blockFacebookAutomation({ reason: 'Facebook session is missing required authenticated cookies' });
    throw new FacebookSessionExpiredError('Facebook session is missing required authenticated cookies');
  }

  const targets = options.targets ?? shuffleArray(FB_GROUP_TARGETS);
  const maxScrolls = options.maxScrollsPerGroup ?? 14;
  let sessionSafe = true;

  try {
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i]!;
      console.log(`\n📂 [${i + 1}/${targets.length}] Scanning group feed: ${target.name} (${target.url})`);

      try {
        const interceptedPosts = await collectGroupFeedPosts(context, target, maxScrolls);
        console.log(`  📊 Intercepted ${interceptedPosts.length} posts from GraphQL during feed scroll.`);

        const listings: RawListing[] = [];
        for (const post of interceptedPosts) {
          totalChecked++;
          // A synthetic URL would generate a new identity on each run. Skip
          // posts for which the feed doesn't supply a stable permalink.
          if (!post.postUrl || (!post.facebookPostId && !/(?:posts|permalink)\/\d+(?:[/?#]|$)/i.test(post.postUrl))
            || !post.text || post.text.length <= 50) continue;
          try {
            const parsed = await parseFacebookPostText(
              post.text, target, cleanFacebookUrl(post.postUrl),
              post.photos, post.rawDate, undefined, post.commerce, post.facebookPostId,
            );
            if (parsed) listings.push(parsed);
          } catch (error) {
            errors++;
            console.error(`  ❌ Failed to reparse ${post.postUrl}:`, error);
          }
        }
        const ingested = await submitFacebookListings(container, target, listings);
        totalInserted += ingested.newSourceItems;
        totalUpdated += ingested.updatedSourceItems;
        errors += ingested.errors.length;
        console.log(`  📥 Canonical feed: new=${ingested.newSourceItems}, updated=${ingested.updatedSourceItems}, unchanged=${ingested.unchangedSourceItems}, errors=${ingested.errors.length}`);
      } catch (err: unknown) {
        errors++;
        if (err instanceof FacebookSessionExpiredError) {
          throw err;
        }
        console.error(`💥 Error in group [${target.name}]:`, err instanceof Error ? err.message : String(err));
      }

      if (i < targets.length - 1) {
        const pauseMs = Math.floor(Math.random() * 20000) + 20000;
        console.log(`⏳ Cooldown: waiting ${Math.round(pauseMs / 1000)}s before next group feed...`);
        await sleepRandom(pauseMs, pauseMs + 1000);
      }
    }
  } catch (error) {
    if (error instanceof FacebookSessionExpiredError) {
      sessionSafe = false;
      blockFacebookAutomation({ reason: error.message, detectedUrl: context.pages().at(-1)?.url() });
    }
    throw error;
  } finally {
    if (sessionSafe) await context.storageState({ path: FB_SESSION_PATH }).catch(() => {});
    await context.close().catch(() => {});
    await camoufox.close();
    releaseLock();
  }

  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('📊 Facebook Feed Re-parser Summary:');
  console.log(`   Checked from Feed : ${totalChecked}`);
  console.log(`   ✨ Updated in DB  : ${totalUpdated}`);
  console.log(`   ➕ Inserted New   : ${totalInserted}`);
  console.log(`   ❌ Errors         : ${errors}`);
  console.log('═══════════════════════════════════════════════════════════════\n');

  return { totalChecked, totalUpdated, totalInserted, errors };
}

// ─── Facebook Freshness Sweep ────────────────────────────────────────────────
// Re-checks stored Facebook posts via an authenticated Camoufox session and
// deactivates ones whose permalink is gone. Needed because the anonymous
// permalink worker (fb-worker.ts) cannot see inside private/login-gated
// groups — those posts would stay "alive" forever in the smart verify queue.
// Conservative by design: only explicit tombstone markers deactivate a
// listing; anything ambiguous stays active.

const FB_DEAD_MARKERS = [
    /this content isn'?t available/i,
    /the link you followed may (be broken|have expired)/i,
    /this page isn'?t available/i,
    /page not found/i,
    /content isn'?t available right now/i,
];

export interface FbFreshnessSweepOptions {
    dryRun?: boolean;
    limit?: number;
}

export async function runFacebookFreshnessSweep(
    containerInstance?: AppContainer,
    options: FbFreshnessSweepOptions = {},
): Promise<{ checked: number; alive: number; dead: number; unknown: number; errors: number }> {
    assertFacebookLocalHost();
    if (env.FB_INGEST_URL) throw new Error('Local Facebook freshness DB writes are disabled in remote ingest mode');
    const container = containerInstance ?? createContainer();
    runMigrations(container.db);

    console.log('═══════════════════════════════════════════════════════════════');
    console.log(`🧹 Facebook Freshness Sweep — authenticated permalink re-check${options.dryRun ? ' (DRY RUN)' : ''}`);
    console.log('═══════════════════════════════════════════════════════════════');

    const safetyState = loadFacebookSafetyState();
    if (safetyState.status === 'blocked') {
        console.warn(`⛔ Facebook automation is safety-locked: ${safetyState.reason ?? 'manual login required'}`);
        return { checked: 0, alive: 0, dead: 0, unknown: 0, errors: 0 };
    }
    if (!fs.existsSync(FB_SESSION_PATH)) {
        console.error('❌ Cannot run Facebook freshness sweep without active data/fb_session.json.');
        return { checked: 0, alive: 0, dead: 0, unknown: 0, errors: 1 };
    }

    // Only check listings that are actually due by the smart-queue cadence
    // (fresh ≤7d → 12h · mid ≤30d → 72h · old >30d → 7d).
    const due = container.propertiesRepo
        .findDueForVerification(options.limit ?? 50)
        .filter((p) => (p.original_url || p.source_url || '').includes('facebook.com'));
    const targets = options.limit ? due.slice(0, options.limit) : due;
    console.log(`📦 ${targets.length} Facebook listings due for verification.`);
    if (targets.length === 0) {
        return { checked: 0, alive: 0, dead: 0, unknown: 0, errors: 0 };
    }

    console.log('🏠 Direct connection enabled.');

    let checked = 0;
    let alive = 0;
    let dead = 0;
    let unknown = 0;
    let errors = 0;
    let sessionSafe = true;

    const releaseLock = acquireFacebookRuntimeLock('scrape');
    let camoufox: CamoufoxBrowser;
    let context: BrowserContext;
    try {
        camoufox = await launchCamoufox({ headless: true });
        try {
            context = await camoufox.browser.newContext({ storageState: FB_SESSION_PATH });
        } catch (error) {
            await camoufox.close().catch(() => {});
            throw error;
        }
    } catch (error) {
        releaseLock();
        throw error;
    }

    try {
        const accountId = await getAuthenticatedFacebookAccountId(context);
        if (!accountId) {
            throw new FacebookSessionExpiredError('Facebook session is missing required authenticated cookies');
        }

        for (const prop of targets) {
            const rawUrl = prop.original_url || prop.source_url;
            if (!rawUrl) {
                continue;
            }
            const url = cleanFacebookUrl(rawUrl);
            const page = await context.newPage();
            try {
                await attachTrafficGuard(page);
                await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
                await sleepRandom(1500, 3000);

                const challenge = await detectFacebookChallenge(page);
                if (challenge) {
                    throw new FacebookSessionExpiredError(`${challenge}: ${page.url()}`);
                }

                const bodyText = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
                checked++;

                if (FB_DEAD_MARKERS.some((re) => re.test(bodyText))) {
                    dead++;
                    console.log(`  🪦 #${prop.id} "${prop.title.slice(0, 45)}" — post tombstone`);
                    if (!options.dryRun) container.propertiesRepo.deactivateProperty(prop.id);
                } else if (bodyText.trim().length > 200) {
                    alive++;
                    container.propertiesRepo.markVerified(prop.id);
                } else {
                    unknown++;
                    console.log(`  ❓ #${prop.id} "${prop.title.slice(0, 45)}" — inconclusive page, kept active`);
                }
            } catch (err) {
                if (err instanceof FacebookSessionExpiredError) throw err;
                errors++;
                console.warn(`  ⚠️ #${prop.id} check failed: ${err instanceof Error ? err.message : err}`);
            } finally {
                await page.close().catch(() => {});
            }

            await sleepRandom(8000, 18000);
        }
    } catch (error) {
        if (error instanceof FacebookSessionExpiredError) {
            sessionSafe = false;
            blockFacebookAutomation({ reason: error.message, detectedUrl: context.pages().at(-1)?.url() });
        }
        throw error;
    } finally {
        if (sessionSafe) await context.storageState({ path: FB_SESSION_PATH }).catch(() => {});
        await context.close().catch(() => {});
        await camoufox.close().catch(() => {});
        releaseLock();
    }

    console.log('\n📊 Facebook freshness summary:');
    console.log(`   Checked  : ${checked}`);
    console.log(`   ✅ Alive   : ${alive}`);
    console.log(`   🪦 Dead    : ${dead}${options.dryRun ? ' (dry run — nothing deactivated)' : ' → deactivated'}`);
    console.log(`   ❓ Unknown : ${unknown}`);
    console.log(`   ⚠️ Errors  : ${errors}`);

    if (!options.dryRun && (dead > 0 || errors > 0)) {
        await container.alertService.info(
            `🧹 <b>Facebook Freshness Sweep:</b> ${checked} checked — ${dead} dead deactivated, ${alive} alive, ${unknown} inconclusive, ${errors} errors.`,
        );
    }

    return { checked, alive, dead, unknown, errors };
}

// ─── Main Runner ──────────────────────────────────────────────────────────────

export async function runFacebookScraper(
  containerInstance?: AppContainer,
  options: {
    targets?: FBGroupTarget[];
    maxScrollsPerGroup?: number;
    /** Opt-in only; each expected count must be verified from the source post. */
    mediaCaptureRequests?: MediaCaptureRequest[];
    /** Bounded opt-in pilot: one group, up to five new posts and three gallery attempts. */
    automaticMediaPilot?: boolean;
  } = {},
): Promise<{
  totalScraped: number;
  inserted: number;
  duplicates: number;
  errors: number;
  wireBytesTransferred: number;
}> {
  assertFacebookLocalHost();
  console.log('═══════════════════════════════════════════════════════════════');
  console.log('🤖 Facebook Groups Real Estate Scraper — HomEasy');
  console.log('═══════════════════════════════════════════════════════════════');

  const remoteMode = Boolean(env.FB_INGEST_URL);
  const mediaUploadUrl = env.FB_INGEST_URL?.replace(/\/ingest\/?$/, '/media');
  if ((options.mediaCaptureRequests?.length || options.automaticMediaPilot) && (!remoteMode || !mediaUploadUrl
    || mediaUploadUrl === env.FB_INGEST_URL)) {
    throw new Error('Media capture requires a configured Facebook media upload endpoint');
  }
  if (options.automaticMediaPilot) {
    if (options.targets?.length !== 1 || options.maxScrollsPerGroup !== 1 || options.mediaCaptureRequests?.length) {
      throw new Error('Automatic media pilot requires exactly one group, one scroll and no manual capture requests');
    }
    for (const directory of [path.resolve('data/fb_outbox'), FB_MEDIA_OUTBOX_DIR]) {
      if (fs.existsSync(directory) && fs.readdirSync(directory).some(file => file.endsWith('.json'))) {
        throw new Error('Automatic media pilot requires empty ingestion and media outboxes');
      }
    }
  }
  // On the Mac remote-mode owns only pinned browser/session files and its durable outbox.
  // The VPS API is the sole canonical database writer.
  const container = remoteMode ? undefined : (containerInstance ?? createContainer());
  if (!remoteMode && container) {
    runMigrations(container.db);
    installLegacyPropertiesWriteGuard(container.db);
  }
  if (remoteMode) {
    if (!env.FB_INGEST_TOKEN) throw new Error('FB_INGEST_TOKEN is required when FB_INGEST_URL is set');
    try {
      const replayed = await flushConfiguredFacebookOutbox();
      console.log(`📤 Replayed Facebook outbox: ${replayed.newSourceItems} new, ${replayed.updatedSourceItems} updated.`);
    } catch (err) {
      console.warn('⚠️ Facebook outbox still pending; newly collected posts will be queued locally:', err);
    }
    if (fs.existsSync(FB_MEDIA_OUTBOX_DIR) && mediaUploadUrl && mediaUploadUrl !== env.FB_INGEST_URL) {
      try {
        await flushFacebookMediaOutbox(FB_MEDIA_OUTBOX_DIR, mediaUploadUrl, env.FB_INGEST_TOKEN!);
      } catch (err) {
        console.warn('⚠️ Facebook media outbox remains pending:', err);
      }
    }
  }

  const safetyState = loadFacebookSafetyState();
  if (safetyState.status === 'blocked') {
    console.warn(`⛔ Facebook automation is safety-locked: ${safetyState.reason ?? 'manual login required'}`);
    return { totalScraped: 0, inserted: 0, duplicates: 0, errors: 0, wireBytesTransferred: 0 };
  }

  if (!fs.existsSync(FB_SESSION_PATH)) {
    console.warn(`\n⚠️  Facebook session not found at: ${FB_SESSION_PATH}`);
    console.warn('👉 Run "npm run fb:login" locally.\n');
    await container?.notifierService.notifyAdmins(
      '⚠️ <b>Facebook session not found.</b> Run <code>npm run fb:login</code> on the scraper host.',
    );
    return { totalScraped: 0, inserted: 0, duplicates: 0, errors: 1, wireBytesTransferred: 0 };
  }

  let totalScraped = 0;
  let totalInserted = 0;
  let totalDuplicates = 0;
  let totalErrors = 0;
  let totalWireBytes = 0;
  let context: BrowserContext | null = null;
  let camoufox: CamoufoxBrowser | null = null;
  let sessionSafe = true;
  const releaseLock = acquireFacebookRuntimeLock('scrape');

  try {
    console.log('🏠 Direct connection enabled.');
    camoufox = await launchCamoufox({ headless: true });
    context = await camoufox.browser.newContext({ storageState: FB_SESSION_PATH });
    const accountId = await getAuthenticatedFacebookAccountId(context);
    if (!accountId) throw new FacebookSessionExpiredError('Facebook session is missing required authenticated cookies');

    // Determine targets: custom targets (if specified) or round-robin batch
    let targets: FBGroupTarget[];
    if (options.targets && options.targets.length > 0) {
      targets = options.targets;
      console.log(`📋 [Custom Targets] Scanning ${targets.length} specified groups.`);
    } else {
      const { batch, nextCursor } = getNextGroupBatch(FB_GROUP_TARGETS, env.FB_GROUPS_PER_CYCLE);
      targets = batch;
      console.log(
        `🔄 [Round-Robin] Selected batch of ${targets.length} groups (next cursor: ${nextCursor}/${FB_GROUP_TARGETS.length}).`,
      );
    }

    const maxScrolls = options.maxScrollsPerGroup ?? env.FB_MAX_SCROLLS_PER_GROUP ?? 1;

    for (let i = 0; i < targets.length; i++) {
      const target = targets[i]!;

      try {
        const groupResult = await scrapeFacebookGroup(context, target, options.automaticMediaPilot ? 5 : 10, container, maxScrolls, options.automaticMediaPilot);
        const listings = groupResult.listings;
        totalWireBytes += groupResult.wireBytes;
        totalScraped += listings.length;

        console.log(`\n📥 Ingesting ${listings.length} listings from [${target.name}]...`);

        const acknowledgedNewListings: RawListing[] = [];
        const result = await submitFacebookListings(
          container, target, listings,
          () => { if (groupResult.progress) commitFacebookGroupProgress(groupResult.progress); },
          options.automaticMediaPilot ? listing => { acknowledgedNewListings.push(listing); } : undefined,
        );
        totalInserted += result.newSourceItems;
        totalDuplicates += result.unchangedSourceItems;
        totalErrors += result.errors.length;
        console.log(`  📥 Canonical: new=${result.newSourceItems}, changed=${result.updatedSourceItems}, unchanged=${result.unchangedSourceItems}, errors=${result.errors.length}`);
        const eligibleRequests = options.automaticMediaPilot
          ? selectMediaCaptureRequests(acknowledgedNewListings, groupResult.automaticMediaRequests ?? [])
          : selectMediaCaptureRequests(listings, options.mediaCaptureRequests ?? []);
        const requests = options.automaticMediaPilot ? eligibleRequests.slice(0, 3) : eligibleRequests;
        let uploadedGalleries = 0;
        let uploadedPhotos = 0;
        let uploadedBytes = 0;
        let attempts = 0;
        if (result.errors.length === 0 && requests.length && mediaUploadUrl) {
          for (const request of requests) {
            attempts++;
            const mediaPage = await context.newPage();
            try {
              await attachTrafficGuard(mediaPage);
              const mediaBatch = await captureFacebookPostMedia(mediaPage, request.postUrl, request.expectedCount, fetch, false, groupResult.progress?.groupId, request.expectedPhotoIds, request.marketplace);
              const challenge = await detectFacebookChallenge(mediaPage);
              if (challenge) throw new FacebookSessionExpiredError(challenge);
              if (!mediaBatch) {
                console.warn(`⚠️ Media skipped: ${request.postUrl} (no complete matching gallery)`);
                continue;
              }
              queueFacebookMedia(FB_MEDIA_OUTBOX_DIR, mediaBatch);
              await flushFacebookMediaOutbox(FB_MEDIA_OUTBOX_DIR, mediaUploadUrl, env.FB_INGEST_TOKEN!);
              uploadedGalleries++;
              uploadedPhotos += mediaBatch.photos.length;
              const bytes = mediaBatch.photos.reduce((sum, photo) => sum + Buffer.from(photo.fullBase64, 'base64').length + Buffer.from(photo.thumbBase64, 'base64').length, 0);
              uploadedBytes += bytes;
              console.log(`📷 Media acknowledged: ${request.postUrl}, ${mediaBatch.photos.length} photos, ${bytes} bytes`);
            } catch (error) {
              if (error instanceof FacebookSessionExpiredError) throw error;
              console.warn('⚠️ Source-bound Facebook media capture remains incomplete:', error);
            } finally {
              await mediaPage.close().catch(() => {});
            }
          }
        }
        if (options.automaticMediaPilot) {
          console.log(`📷 Automatic media pilot: new=${acknowledgedNewListings.length}, eligible=${eligibleRequests.length}, attempted=${attempts}, uploaded=${uploadedGalleries}, photos=${uploadedPhotos}, bytes=${uploadedBytes}`);
        }
      } catch (err: unknown) {
        if (err instanceof FacebookSessionExpiredError) {
          sessionSafe = false;
          blockFacebookAutomation({
            reason: err.message,
            detectedUrl: context?.pages().at(-1)?.url(),
          });
          await container?.alertService.critical(
            '<b>Facebook automation safety-locked.</b> Run <code>npm run fb:login</code> locally to inspect and restore the session.',
          );
          totalErrors++;
          break;
        } else {
          totalErrors++;
          console.error(`💥 Error processing group [${target.name}]:`, err instanceof Error ? err.message : String(err));
        }
      }

      // Randomized human-like cooldown (15s to 35s) between groups to evade rate-limits
      if (i < targets.length - 1) {
        const cooldownMs = Math.floor(Math.random() * 20000) + 15000;
        console.log(`⏳ Anti-bot cooldown: waiting ${Math.round(cooldownMs / 1000)}s before next group...`);
        await sleepRandom(cooldownMs, cooldownMs + 1000);
      }
    }
  } catch (err: unknown) {
    if (err instanceof FacebookSessionExpiredError) {
      sessionSafe = false;
      blockFacebookAutomation({ reason: err.message, detectedUrl: context?.pages().at(-1)?.url() });
      await container?.alertService.critical(
        '<b>Facebook automation safety-locked.</b> Run <code>npm run fb:login</code> locally to restore the session.',
      );
    } else {
      console.error('💥 Fatal Facebook scraper error:', err instanceof Error ? err.message : String(err));
    }
    totalErrors++;
  } finally {
    if (context && sessionSafe) await context.storageState({ path: FB_SESSION_PATH }).catch(() => {});
    if (context) await context.close().catch(() => {});
    if (camoufox) await camoufox.close().catch(() => {});
    releaseLock();
    await container?.notifierService.flushNotificationQueue().catch((err) => console.error('[Notifier] Flush error:', err));
  }

  const totalMb = (totalWireBytes / 1024 / 1024).toFixed(2);
  const totalKb = Math.round(totalWireBytes / 1024);

  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('📊 Facebook Scraper Summary:');
  console.log(`   Total Scraped      : ${totalScraped}`);
  console.log(`   ✅ Inserted        : ${totalInserted}`);
  console.log(`   🔁 Duplicates      : ${totalDuplicates}`);
  console.log(`   ❌ Errors          : ${totalErrors}`);
  console.log(`   🌐 Observed response bytes : ${totalMb} MB (${totalKb} KB)`);
  console.log('═══════════════════════════════════════════════════════════════\n');

  return {
    totalScraped,
    inserted: totalInserted,
    duplicates: totalDuplicates,
    errors: totalErrors,
    wireBytesTransferred: totalWireBytes,
  };
}

// ─── CLI entry point ──────────────────────────────────────────────────────────

if (require.main === module) {
  const smokeMode = process.argv.includes('--smoke');
  const freshnessMode = process.argv.includes('--freshness');
  const automaticMediaPilot = process.argv.includes('--media-pilot');
  if (automaticMediaPilot && (!smokeMode || freshnessMode)) {
    throw new Error('--media-pilot requires --smoke and cannot be used with --freshness');
  }
  const groupArg = process.argv.find((arg) => arg.startsWith('--group='));
  const groupIndex = Math.max(0, Number.parseInt(groupArg?.split('=')[1] ?? '0', 10) || 0);
  const options = smokeMode
    ? { targets: FB_GROUP_TARGETS[groupIndex] ? [FB_GROUP_TARGETS[groupIndex]] : [FB_GROUP_TARGETS[0]!], maxScrollsPerGroup: 1, automaticMediaPilot }
    : undefined;
  const runner = freshnessMode
    ? runFacebookFreshnessSweep(undefined, {
        dryRun: process.argv.includes('--dry-run'),
        limit: Number.parseInt(
          process.argv.find((a) => a.startsWith('--freshness-limit='))?.split('=')[1] ?? '',
          10,
        ) || undefined,
      })
    : runFacebookScraper(undefined, options);
  runner
    .then((result) => process.exit(result.errors > 0 ? 1 : 0))
    .catch((err) => {
      console.error('💥 Fatal:', err);
      process.exit(1);
    });
}
