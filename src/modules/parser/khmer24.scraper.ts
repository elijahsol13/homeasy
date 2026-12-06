/**
 * Khmer24 Scraper — Camoufox + Nuxt SSR Parsing
 *
 * Strategy:
 *  - Use pinned Camoufox with Playwright to load Khmer24 feed/detail pages.
 *  - Attach the traffic guard to avoid unnecessary heavy resources.
 *  - Extract province/category-verified listing URLs from Nuxt SSR feed data.
 *  - Visit selected listing pages in the same browser context.
 *  - Extract raw text, price, and apply the "-b.jpg" trick for high-res photos.
 *  - Yield the raw data to the AI-First Ingestor pipeline for semantic extraction.
 */

import path from 'path';
import fs from 'fs';
import type { Browser, BrowserContext, Page } from 'playwright';
import type { RawListing } from './schemas';
import { classifyKhmer24DetailLiveness, khmer24DetailAdId } from './khmer24-liveness';
import { runMigrations } from '../../database/migrate';
import { assertLegacyPropertiesUnchanged, installLegacyPropertiesWriteGuard, snapshotLegacyProperties } from '../../database/legacy-write-guard';
import type { AppContainer } from '../../container';
import { createContainer } from '../../container';
import type { PropertyCategory } from '../../config/settings';
import type { LiveListingEnvelope } from './live-source-adapters';
import type { ListingExtractionObserver, ListingRetryObserver } from './canonical-listing-extractor';
import {
  extractListingsBatchWithLLM,
  categoryFromPropertyType,
  isExcessiveKhmer,
  type LLMExtractedListing,
} from './extractor';
import { isNonRealEstateSpam } from './spam-detector';
import { isCoordinateInSanityBounds, resolveGoogleMapsShortlink } from '../../config/locations';
import type { CamoufoxBrowser } from './camoufox-server';
import { launchKhmer24Camoufox, khmer24StorageState } from './khmer24-browser';
import { attachTrafficGuard } from './traffic-guard';
import { isKhmer24ChallengePage, isKhmer24OriginalWithinDays, isStaleKhmer24Original, khmer24DetailGallery, khmer24OriginalPostedAt, khmer24PublishedAt, khmer24SellerAddress, khmer24SourceLocation } from './khmer24-http';
import { isKnownKhmer24AdministrativePin, sourceAssertsSiemReapPropertyCity } from './source-geography';
import { khmer24SourceSangkat } from './listing-extraction';
import { isUnenrichedKhmer24Listing } from './khmer24-source-text';
import { factualListingFallback } from './listing-editorial';

export const K24_SESSION_PATH = path.join(process.cwd(), 'data', 'k24_session.json');
export const K24_DEVICE_PATH = path.join(process.cwd(), 'data', 'k24_device.json');

export class Khmer24SessionExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Khmer24SessionExpiredError';
  }
}

/** A dead Playwright browser cannot be reused for another Khmer24 detail. */
export function isKhmer24BrowserClosedError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /browser closed|browser has been closed|target page, context or browser has been closed/i.test(message);
}

// ─── Target Definitions ───────────────────────────────────────────────────────

export interface ScrapeTarget {
  name: string;
  category: PropertyCategory;
  city: 'siem_reap' | 'phnom_penh';
  type?: 'rent' | 'sale';
  categorySlug: string;
  locationSlug: string;
}

export const KHMER24_TARGETS: ScrapeTarget[] = [
  { name: 'Siem Reap — Houses for Rent', category: 'house', city: 'siem_reap', type: 'rent', categorySlug: 'house-for-rent', locationSlug: 'siem-reap' },
  { name: 'Siem Reap — Apartments & Condos for Rent', category: 'apartment', city: 'siem_reap', type: 'rent', categorySlug: 'apartment-for-rent', locationSlug: 'siem-reap' },
  { name: 'Siem Reap — Rooms for Rent', category: 'room', city: 'siem_reap', type: 'rent', categorySlug: 'room-for-rent', locationSlug: 'siem-reap' },
];

export function buildFeedPageUrl(target: ScrapeTarget, days?: 2 | 14, limit?: number): string {
  // Khmer24 recognizes province=siem-reap; location=siem-reap leaves the city unselected.
  const query = new URLSearchParams({
    province: target.locationSlug,
    sortby: 'newads',
    date: days === 14 ? 'last-14-days' : 'last-7-days',
  });
  // Khmer24 SSR honors limit=250 (verified on all three rental feeds); no pagination needed today.
  if (limit && limit > 30) query.set('limit', String(limit));
  return `https://www.khmer24.com/en/c-${target.categorySlug}?${query}`;
}

/**
 * Khmer24 places promoted ads from other provinces at the start of a filtered
 * Nuxt feed. Resolve the SSR references and enforce the actual post province
 * before applying the listing limit. Do not fall back to unfiltered DOM links.
 */
export function parseKhmer24FeedNuxtData(
  payload: string,
  target: Pick<ScrapeTarget, 'locationSlug' | 'categorySlug'>,
  maxLinks: number,
  requireValidFeed = false,
  fullCoverage = false,
): string[] {
  requireValidFeed ||= fullCoverage;
  const invalidFeed = (): string[] => {
    if (requireValidFeed) throw new Error('Khmer24 feed is missing, malformed, or contains no eligible posts despite a nonzero count');
    return [];
  };
  if (fullCoverage && (!Number.isSafeInteger(maxLinks) || maxLinks <= 0)) return invalidFeed();
  if (maxLinks <= 0) return [];
  if (!payload) return invalidFeed();

  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    return invalidFeed();
  }
  if (!Array.isArray(raw)) return invalidFeed();

  const resolve = (value: unknown): unknown => typeof value === 'number' ? raw[value] : value;
  const asObject = (value: unknown): Record<string, unknown> | null =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;

  const candidates = raw.filter(item => {
    const feed = asObject(item);
    return feed && 'total' in feed && 'limit' in feed && 'data' in feed;
  });
  if (requireValidFeed && candidates.length !== 1) return invalidFeed();
  let confirmedEmpty = false;
  for (const item of candidates) {
    const feed = asObject(item);
    if (!feed || !('total' in feed) || !('limit' in feed) || !('data' in feed)) continue;
    const data = resolve(feed.data);
    if (data === null || typeof data !== 'object') continue;
    const total = resolve(feed.total);
    const limit = resolve(feed.limit);
    if (requireValidFeed && (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0 ||
        typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0)) return invalidFeed();
    if (fullCoverage && (typeof total !== 'number' || typeof limit !== 'number' ||
        resolve(feed.offset) !== 0 || total > maxLinks || total > limit)) return invalidFeed();
    if (total === 0) confirmedEmpty = true;

    const wrappers = Array.isArray(data) ? data : Object.values(data);
    if (requireValidFeed && total === 0 && wrappers.length === 0 && !Array.isArray(data)) return invalidFeed();
    const links: string[] = [];
    const seen = new Set<string>();
    for (const wrapperRef of wrappers) {
      const wrapper = asObject(resolve(wrapperRef));
      const post = asObject(resolve(wrapper?.data));
      const provinceSlug = resolve(asObject(resolve(post?.location))?.slug);
      const categorySlug = resolve(asObject(resolve(post?.category))?.slug);
      const link = resolve(post?.link);
      const strictEmpty = requireValidFeed && total === 0;
      if (!post || typeof provinceSlug !== 'string' || !provinceSlug.trim() ||
          typeof categorySlug !== 'string' || !categorySlug.trim() ||
          typeof link !== 'string' || !link.includes('-adid-')) {
        if (strictEmpty) return invalidFeed();
        continue;
      }
      let url: URL;
      try {
        url = new URL(link, 'https://www.khmer24.com');
      } catch {
        if (strictEmpty) return invalidFeed();
        continue;
      }
      const adId = khmer24DetailAdId(url.href);
      if (!adId) {
        if (strictEmpty) return invalidFeed();
        continue;
      }
      if (provinceSlug !== target.locationSlug || categorySlug !== target.categorySlug) continue;
      const canonical = `${url.origin}${url.pathname}`;
      if (seen.has(adId)) continue;
      seen.add(adId);
      links.push(canonical);
      if (!requireValidFeed && links.length >= maxLinks) return links;
    }
    // Promoted rows may be excluded, but cannot replace the advertised coverage.
    // A caller requesting fewer links than the provider total can still sample.
    if (requireValidFeed && typeof total === 'number' && typeof limit === 'number') {
      if (links.length < Math.min(total, maxLinks) || (total === 0 && links.length > 0)) return invalidFeed();
    }
    if (fullCoverage && links.length !== total) return invalidFeed();
    if (links.length > 0) return links.slice(0, maxLinks);
  }
  return confirmedEmpty ? [] : invalidFeed();
}

// ─── Browser Automation Helpers ───────────────────────────────────────────────

/**
 * Checks if Cloudflare blocked the page and throws an error if necessary.
 */
async function checkCloudflareBlock(page: Page, url: string) {
  const title = await page.title().catch(() => '');
  if (title.includes('Attention Required') || title.includes('Just a moment') || title.includes('Cloudflare')) {
    throw new Khmer24SessionExpiredError(`Cloudflare blocked access to: ${url} (Title: "${title}")`);
  }
}

/**
 * Custom Traffic Guard: Blocks unneeded heavy visual assets,
 * but ALLOWS scripts and XHR so Nuxt/Vue can hydrate the page.
 */
async function setupRelaxedTrafficGuard(page: Page, stats?: Khmer24RequestCounts) {
  await attachTrafficGuard(page, stats ? {
    onDecision: decision => {
      if (decision === 'blocked') stats.routedBlocked++;
      else stats.routedContinued++;
    },
  } : undefined);
}

/**
 * Parses raw price string to number (e.g. "$ 350" -> 350)
 */
function parseRawPrice(priceStr: string): number | undefined {
  const cleaned = priceStr.replace(/[^0-9.]/g, '');
  const n = parseFloat(cleaned);
  return isNaN(n) ? undefined : n;
}

/**
 * Scrapes individual post URLs from the category feed page.
 *
 * Strategy: Khmer24 (Nuxt 3) fully SSR-renders feed data into __NUXT_DATA__.
 * We load the page once, parse the flat dehydrated payload, resolve the `link`
 * field for each post, and return absolute URLs — no Vue hydration needed.
 */
async function fetchListingUrlsFromFeed(
  ctx: BrowserContext,
  target: ScrapeTarget,
  maxLinks = 15,
  days?: 2 | 14,
  fullCoverage = false,
  stats?: Khmer24RequestCounts,
): Promise<string[]> {
  const feedUrl = buildFeedPageUrl(target, days, maxLinks);
  const page = await ctx.newPage();

  try {
    await setupRelaxedTrafficGuard(page, stats);
    if (stats) stats.feedNavigations++;
    const response = await page.goto(feedUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const status = response?.status();
    if (status === 401 || status === 403) {
      throw new Khmer24SessionExpiredError(`Khmer24 feed HTTP ${status}: ${feedUrl}`);
    }
    if (status !== 200) {
      throw new Error(`Khmer24 feed HTTP ${status ?? 'response missing'}: ${feedUrl}`);
    }
    await checkCloudflareBlock(page, feedUrl);
    if (isKhmer24ChallengePage(await page.content())) {
      throw new Khmer24SessionExpiredError(`Khmer24 feed challenge/block page: ${feedUrl}`);
    }
    const requested = new URL(feedUrl);
    const actual = new URL(page.url());
    if (actual.protocol !== 'https:' || actual.port !== requested.port ||
        !['www.khmer24.com', 'khmer24.com'].includes(actual.hostname) ||
        actual.pathname !== requested.pathname ||
        [...requested.searchParams].some(([key, value]) =>
          actual.searchParams.getAll(key).length !== 1 || actual.searchParams.get(key) !== value)) {
      throw new Error(`Khmer24 feed identity mismatch: ${feedUrl}`);
    }

    const payload = await page.evaluate(() => document.getElementById('__NUXT_DATA__')?.textContent ?? '');
    const links = parseKhmer24FeedNuxtData(payload, target, maxLinks, true, fullCoverage);
    if (links.length === 0) console.warn(`⚠️  [Feed Scraper] No eligible ${target.locationSlug} posts in ${feedUrl}`);
    return links;
  } finally {
    await page.close().catch(() => {});
  }
}

/**
 * Scrapes a single listing detail page using JSON-LD Schema.org data.
 *
 * Khmer24 injects a `Product` + `Offer` schema into every detail page:
 *   - description: full post text (no masks)
 *   - offers.price / offers.priceCurrency: source price and currency
 *   - offers.seller.telephone[]: contact fields when publicly present
 *   - image[]: array of high-res photo URLs (-b.jpg)
 *   - offers.seller.address.streetAddress: seller address, with separate property-location checks
 *
 * Falls back to DOM extraction if JSON-LD is missing or malformed.
 */
export async function scrapeListingDetail(ctx: BrowserContext, target: ScrapeTarget, url: string, requireOriginalDate = false, stats?: Khmer24RequestCounts): Promise<RawListing | null> {
  const page = await ctx.newPage();
  let listing: RawListing | null = null;

  try {
    await setupRelaxedTrafficGuard(page, stats);
    if (stats) stats.detailNavigations++;
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
    const status = response?.status();
    if (status === 401 || status === 403) {
      throw new Khmer24SessionExpiredError(`Khmer24 detail HTTP ${status}: ${url}`);
    }
    if (status !== 200 && status !== 404 && status !== 410) {
      throw new Error(`Khmer24 detail HTTP ${status ?? 'response missing'}: ${url}`);
    }
    await checkCloudflareBlock(page, url);
    const expectedAdId = khmer24DetailAdId(url);
    if (!expectedAdId || khmer24DetailAdId(page.url()) !== expectedAdId) {
      throw new Error(`Khmer24 detail identity mismatch: ${url}`);
    }
    const html = await page.content();
    if (isKhmer24ChallengePage(html)) {
      throw new Khmer24SessionExpiredError(`Khmer24 challenge/block page: ${url}`);
    }
    const liveness = classifyKhmer24DetailLiveness(html, expectedAdId);
    if (status === 404 || status === 410) {
      if (liveness === 'alive') throw new Error(`Khmer24 detail HTTP ${status} contradicts live content: ${url}`);
      return null;
    }

    const nuxtPayload = await page.evaluate(() => document.getElementById('__NUXT_DATA__')?.textContent ?? '');
    const originalPostedAt = khmer24OriginalPostedAt(nuxtPayload, url);
    if (liveness === 'dead' && !originalPostedAt) return null;
    if (requireOriginalDate && !originalPostedAt) {
      throw new Error(`Khmer24 detail missing or invalid original posted_date: ${url}`);
    }

    // ── Primary: extract from JSON-LD (no hydration needed, pure SSR) ──────────
    const extraction = await page.evaluate((adId) => {
      let hasProduct = false;
      const matchingProducts = [];
      // Khmer24 injects a `Product` schema in <script type="application/ld+json">
      const ldScripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]'));
      for (const script of ldScripts) {
        try {
          const raw = JSON.parse(script.textContent || '[]');
          // The data is an array: find the Product entry
          const items = Array.isArray(raw) ? raw : [raw];
          for (const item of items) {
            if (!item || item['@type'] !== 'Product') continue;
            hasProduct = true;
            if ((typeof item.sku === 'string' || (typeof item.sku === 'number' && Number.isSafeInteger(item.sku) && item.sku > 0)) && String(item.sku) === adId) {
              matchingProducts.push(item);
            }
          }
        } catch {
          // malformed JSON-LD — skip
        }
      }
      const productImages: unknown[] = matchingProducts.map(item => item.image);
      const item = matchingProducts.find(item => typeof item.name === 'string' && item.name.trim());
      if (!item) return { hasProduct, product: null, productImages };

      const offer = item.offers || {};
      const seller = offer.seller || {};
      const address = seller.address || {};
      const publishedMeta = document.querySelector('meta[property="article:published_time"],meta[itemprop="datePublished"],meta[name="datePublished"]')?.getAttribute('content');
      // Price: offer.price is already a clean number string e.g. "1300.00"
      const priceStr: string = String(offer.price || '');
      const price = parseFloat(priceStr.replace(/[^0-9.]/g, '')) || undefined;
      const sourceCurrency: 'USD' | 'KHR' | undefined =
        offer.priceCurrency === 'USD' || offer.priceCurrency === 'KHR'
          ? offer.priceCurrency : undefined;
      const currency: string = sourceCurrency || 'USD';
      // Phones: seller.telephone is string | string[] and may be masked.
      const rawPhones = seller.telephone;
      const phones: string[] = Array.isArray(rawPhones) ? rawPhones : rawPhones ? [rawPhones] : [];
      return { hasProduct, productImages, product: {
        title: item.name as string,
        description: typeof item.description === 'string' ? item.description as string : undefined,
        price,
        currency,
        sourceCurrency,
        phone: phones[0] || '',
        allPhones: phones,
        sellerStreetAddress: address.streetAddress as unknown,
        sellerLocality: address.addressLocality as unknown,
        postedAt: item.datePublished || null,
        publishedMeta,
      } };
    }, expectedAdId);
    const extracted = extraction.product;
    if (!extracted && (extraction.hasProduct || !originalPostedAt)) {
      throw new Error(`Khmer24 detail content identity unverified: ${url}`);
    }
    const photos = khmer24DetailGallery(nuxtPayload, url, extraction.productImages);

    if (extracted && extracted.title) {
      // ✅ JSON-LD succeeded — rich structured data
      const phone = extracted.allPhones.find(p => p && !p.toUpperCase().includes('X'));
      const sellerAddress = khmer24SellerAddress(extracted.sellerStreetAddress, extracted.sellerLocality);

      listing = {
        title: extracted.title,
        description: extracted.description ?? '',
        raw_text: extracted.description,
        source_title: extracted.title,
        source_text_origin: 'khmer24_json_ld_product',
        price: extracted.price,
        currency: extracted.currency as 'USD' | 'KHR',
        ...(extracted.price ? {
          source_price: extracted.price,
          source_price_currency: extracted.sourceCurrency,
          source_price_origin: 'khmer24_json_ld_offer' as const,
        } : {}),
        type: target.type ?? 'rent',
        category: target.category,
        location: sellerAddress,
        source_location: sellerAddress,
        source_location_origin: sellerAddress ? 'khmer24_json_ld_seller_address' as const : undefined,
        city: target.city,
        photos,
        phone: phone || undefined,
        posted_at: originalPostedAt ?? khmer24PublishedAt(extracted.postedAt) ?? khmer24PublishedAt(extracted.publishedMeta),
        url,
        source_url: url,
      };

      // JSON-LD sometimes omits offers.price — fall back to a DOM scan of the
      // header block (the <p> right under the title carries the price).
      if (!listing.price) {
        const domPriceText = await page.evaluate(() => {
          const priceRe = /(?:\$|USD|KHR|៛|US\$)\s*\d[\d,.]*|\d[\d,.]*\s*(?:USD|KHR|៛|\$)/i;
          const headerRoot =
            document.querySelector('article header') ||
            document.querySelector('article') ||
            document.querySelector('main');
          if (!headerRoot) return '';
          for (const el of Array.from(headerRoot.querySelectorAll('p, span, div'))) {
            if (el.children.length > 0) continue;
            const t = (el.textContent || '').trim();
            if (t.length <= 40 && priceRe.test(t)) return t;
          }
          const el = document.querySelector('[class*="text-error-500"]') || document.querySelector('[class*="price"]');
          return el?.textContent?.trim() || '';
        });
        const domPrice = parseRawPrice(domPriceText);
        if (domPrice) {
          listing.price = domPrice;
          listing.source_price = domPrice;
          listing.source_price_origin = 'khmer24_dom_header';
          listing.source_price_currency = /KHR|៛/i.test(domPriceText) ? 'KHR' : /USD|\$/i.test(domPriceText) ? 'USD' : undefined;
          if (listing.source_price_currency) listing.currency = listing.source_price_currency;
        }
      }
    } else {
      // ── Fallback: DOM extraction (CSS selectors + visible text) ────────────
      // Wait for h1 to confirm page rendered
      await page.waitForSelector('h1', { timeout: 8000 }).catch(() => {});

      const domData = await page.evaluate(() => {
        const h1 = document.querySelector('h1')?.textContent?.trim() || '';

        // Price: sits in the article header block, same container as the title —
        // the <p> sibling right below the h1 (per site layout), historically
        // styled text-error-500. Try semantic scan first, then class heuristics.
        const priceRe = /(?:\$|USD|KHR|៛|US\$)\s*\d[\d,.]*|\d[\d,.]*\s*(?:USD|KHR|៛|\$)/i;
        let priceText = '';
        const headerRoot =
          document.querySelector('article header') ||
          document.querySelector('article') ||
          document.querySelector('main');
        if (headerRoot) {
          const nodes = Array.from(headerRoot.querySelectorAll('p, span, div'));
          for (const el of nodes) {
            if (el.children.length > 0) continue; // leaf nodes only
            const t = (el.textContent || '').trim();
            if (t.length <= 40 && priceRe.test(t)) {
              priceText = t;
              break;
            }
          }
        }
        if (!priceText) {
          const priceEl =
            document.querySelector('[class*="text-error-500"]') ||
            document.querySelector('[class*="price"]');
          priceText = priceEl?.textContent?.trim() || '';
        }

        // Description: whitespace-break-spaces paragraph is the post body
        const descEl = document.querySelector('[class*="whitespace-break-spaces"]');
        const description = descEl?.textContent ?? undefined;

        // Phones from tel: links
        const phones = Array.from(document.querySelectorAll('a[href^="tel:"]'))
          .map(a => a.getAttribute('href')?.replace(/^tel:/i, '') || '')
          .filter(p => p && !p.toUpperCase().includes('X'));

        const postedAt = document.querySelector('meta[property="article:published_time"],meta[itemprop="datePublished"],meta[name="datePublished"]')?.getAttribute('content');

        return { h1, priceText, description, phones, postedAt };
      });

      if (!domData.h1) throw new Error(`Khmer24 detail has no listing title: ${url}`);

      listing = {
        title: domData.h1,
        description: domData.description?.trim() ?? '',
        raw_text: domData.description,
        source_title: domData.h1,
        source_text_origin: 'khmer24_dom_detail',
        price: parseRawPrice(domData.priceText),
        currency: /KHR|៛/i.test(domData.priceText) ? 'KHR' : 'USD',
        source_price: parseRawPrice(domData.priceText),
        ...(parseRawPrice(domData.priceText) ? {
          source_price_origin: 'khmer24_dom_header' as const,
          source_price_currency: /KHR|៛/i.test(domData.priceText) ? 'KHR' as const :
            /USD|\$/i.test(domData.priceText) ? 'USD' as const : undefined,
        } : {}),
        type: target.type ?? 'rent',
        category: target.category,
        location: undefined,
        city: target.city,
        photos,
        phone: domData.phones[0] || undefined,
        posted_at: originalPostedAt ?? khmer24PublishedAt(domData.postedAt),
        url,
        source_url: url,
      };
    }
    if (listing) {
      Object.assign(listing, khmer24SourceLocation(nuxtPayload, url, target.city, listing.raw_text ?? ''));
      if (listing.maps_url) {
        const resolvedMap = await resolveGoogleMapsShortlink(listing.maps_url, 2500);
        listing.maps_url = resolvedMap.resolvedUrl;
        const point = resolvedMap.coordinates;
        if (point && isCoordinateInSanityBounds(point.latitude, point.longitude, target.city)
          && !isKnownKhmer24AdministrativePin(point.latitude, point.longitude)) {
          listing.latitude = point.latitude;
          listing.longitude = point.longitude;
        }
      }
    }
  } finally {
    await page.close().catch(() => {});
    await new Promise(r => setTimeout(r, Math.random() * 2000 + 1000)); // Gentle jitter
  }

  return listing;
}

// ─── Target Scraper ───────────────────────────────────────────────────────────

/**
 * Called once per validated feed, before any detail navigation, including on
 * browser recovery. The count includes IDs later excluded by date or liveness.
 * A caller can reserve its remaining collection budget here and throw to abort.
 */
export type Khmer24DiscoveryCallback = (count: number) => void | Promise<void>;

/** Browser-observed events only; excludes external HTTP operations such as map-link resolution.
 * Category attempts include failed launches and cancellation before launch.
 * Responses include HTTP errors; failed requests include intentional aborts.
 * Routing counts are decisions before execution, not guaranteed network transfers.
 */
export interface Khmer24RequestCounts {
  categoryAttempts: number;
  feedNavigations: number;
  detailNavigations: number;
  observedRequests: number;
  responses: number;
  failedRequests: number;
  routedContinued: number;
  routedBlocked: number;
}

export async function scrapeTargetWithBrowser(
  browser: Browser,
  target: ScrapeTarget,
  maxListings = 15,
  days?: 2 | 14,
  fullCoverage = false,
  onDiscovery?: Khmer24DiscoveryCallback,
  stats?: Khmer24RequestCounts,
): Promise<RawListing[]> {
  console.log(`\n🔎 Scraping [${target.name}]...`);
  const listings: RawListing[] = [];
  let staleCount = 0;
  let unknownDateCount = 0;

  const contextOptions: Parameters<Browser['newContext']>[0] = {};

  const storageState = khmer24StorageState(K24_SESSION_PATH);
  if (storageState) contextOptions.storageState = storageState;

  const ctx = await browser.newContext(contextOptions);

  try {
    if (stats) {
      ctx.on('request', () => { stats.observedRequests++; });
      ctx.on('response', () => { stats.responses++; });
      ctx.on('requestfailed', () => { stats.failedRequests++; });
    }
    // 1. Get raw URLs from feed
    const urls = await fetchListingUrlsFromFeed(ctx, target, maxListings, days, fullCoverage, stats);
    await onDiscovery?.(urls.length);
    console.log(`  🔗 Found ${urls.length} raw URLs in feed.`);

    // 2. Process each URL
    for (const url of urls) {
      console.log(`  📄 Processing: ${url.split('/').pop()}`);
      const listing = await scrapeListingDetail(ctx, target, url, days !== undefined || fullCoverage, stats);
      if (listing) {
        if (days !== undefined && !isKhmer24OriginalWithinDays(listing.posted_at, days)) {
          staleCount++;
          console.log(`  ⏳ Skipping original post outside ${days}-day window (${listing.posted_at}): ${url.split('/').pop()}`);
          continue;
        }
        if (days === undefined && isStaleKhmer24Original(listing.posted_at)) {
          staleCount++;
          console.log(`  ⏳ Skipping original post over 30 days old (${listing.posted_at}): ${url.split('/').pop()}`);
          continue;
        }
        if (!listing.posted_at) unknownDateCount++;
        listings.push(listing);
      }
    }
  } finally {
    await ctx.close().catch(() => {});
  }

  console.log(`  ✅ Eligible ${listings.length}; skipped stale ${staleCount}; unknown date ${unknownDateCount} [${target.name}]`);
  return listings;
}

/**
 * Use a fresh browser per category to bound Camoufox/Firefox memory growth.
 * A crashed browser discards only this category's in-memory scrape and is
 * restarted once; ingestion happens later, so retries cannot double-ingest.
 */
export async function scrapeTargetWithRecovery(
  target: ScrapeTarget,
  maxListings = 15,
  launchBrowser: () => Promise<CamoufoxBrowser> = () => launchKhmer24Camoufox({ headless: true, devicePath: K24_DEVICE_PATH }),
  days?: 2 | 14,
  fullCoverage = false,
  onDiscovery?: Khmer24DiscoveryCallback,
  stats?: Khmer24RequestCounts,
): Promise<RawListing[]> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let handle: CamoufoxBrowser | null = null;
    try {
      if (stats) stats.categoryAttempts++;
      handle = await launchBrowser();
      return await scrapeTargetWithBrowser(handle.browser, target, maxListings, days, fullCoverage, onDiscovery, stats);
    } catch (err: unknown) {
      if (attempt !== 0 || !isKhmer24BrowserClosedError(err)) throw err;
      console.warn(`⚠️  [Khmer24] Camoufox closed while scraping ${target.name}; restarting this category once.`);
    } finally {
      await handle?.close().catch(() => {});
    }
  }
  throw new Error(`Khmer24 browser recovery exhausted for ${target.name}`);
}

// ─── AI-First Enrichment (micro-batched, same model cascade as Facebook) ─────

/** Number of listings sent per Gemini request — balances token cost vs. per-item accuracy. */
const LLM_BATCH_SIZE = 6;

/**
 * Rewrites title/description to clean English and backfills structured fields
 * (bedrooms, category, deposit, utilities, etc.) via the Gemini model cascade,
 * sent in micro-batches of `LLM_BATCH_SIZE` to conserve API quota — mirrors the
 * batching pattern used by `scripts/reparse-listings.ts`.
 *
 * Listings the LLM flags as non-real-estate/land, or whose translated description
 * is still >10% Khmer (low translation quality), are dropped. If the batch call
 * fails or omits an item, that listing is ingested with its original scraped
 * text rather than being silently discarded.
 */
const KHMER24_EXTRACTION_HINTS = `
Source: Khmer24. For each item, text includes the source heading and body. The separate
platform_metadata object comes from Khmer24's structured page fields and may contain
defaults, stale categories or errors inserted by the seller. Compare every metadata value
with the headline and free-form description. Explicit text overrides a contradictory form
field; when either is unclear or genuinely conflicting, return null for the disputed fact.
Do not assume an address/price/room-count field exists if it was not supplied. A "for-rent"
section can still contain a sale listing: use is_supported_listing=false for a clear sale.
Return exactly the shared canonical JSON keys including city, sangkat and rejection_reason.
Preserve stated Khmer facts, amounts, units, rates and conditions in accurate English.
`;

/** A missing enrichment result is inconclusive: the extractor also omits low-quality translations. */
export function classifyKhmer24Listing(enriched: RawListing | undefined): NonNullable<LiveListingEnvelope['classification']> {
  if (enriched?.is_real_estate === true) return 'HOUSING_SUPPLY';
  if (enriched?.is_real_estate === false) return 'IRRELEVANT';
  return 'UNCLASSIFIED';
}

export async function enrichListingsWithLLM(
  listings: RawListing[],
  options: { inclusive?: boolean; savedSource?: boolean; onAttempt?: ListingExtractionObserver; onRetry?: ListingRetryObserver } = {},
): Promise<RawListing[]> {
  if (listings.length === 0) return listings;

  // Pre-filter obvious spam before spending any Gemini quota on it.
  const inclusiveResults = new Map<number, RawListing>();
  const candidates = listings.flatMap((original, originalIndex) => {
    // Preserve the verbatim source heading before the AI replaces title with
    // its English rendering; downstream room checks need the original heading.
    const freshSource = !options.savedSource && !original.source_text_origin && isUnenrichedKhmer24Listing(original);
    const listing = { ...original, source_title: original.source_title ?? (freshSource ? original.title : undefined) };
    const sourceBody = original.raw_text ?? (freshSource && original.source_title === undefined ? original.description : undefined);
    const spamCheck = isNonRealEstateSpam(listing.source_title ?? '', sourceBody ?? '');
    if (spamCheck.isSpam) {
      console.log(`  ⏩ [Skipped - Spam] "${(listing.title ?? '').slice(0, 40)}": ${spamCheck.reason}`);
      if (options.inclusive) {
        inclusiveResults.set(originalIndex, {
          ...listing, is_real_estate: null, review_status: 'pending',
          review_reason: `Spam prefilter: ${spamCheck.reason}`,
        });
      }
      return [];
    }
    return [{ listing, originalIndex, sourceBody }];
  });

  const llmResults = new Map<number, LLMExtractedListing>();
  for (let i = 0; i < candidates.length; i += LLM_BATCH_SIZE) {
    const chunk = candidates.slice(i, i + LLM_BATCH_SIZE);
    const batchInput = chunk.map(({ listing, sourceBody }, idx) => ({
      id: i + idx,
      // Use the source post, not a potentially normalized/translated display
      // description, when extracting facts or verifying literal room counts.
      text: `${listing.source_title ?? ''}\n\n${sourceBody ?? ''}`.trim(),
      platformMetadata: {
        ...(listing.source_price != null ? { asking_price: listing.source_price } : {}),
        ...(listing.source_price_currency ? { asking_currency: listing.source_price_currency } : {}),
        ...(listing.source_price_origin ? { asking_price_origin: listing.source_price_origin } : {}),
        // The JSON-LD seller address is retained for provenance. It may describe
        // the seller's office, and listing.location may be a previous AI output.
        // Neither can independently establish the property's location.
        ...(listing.category ? { platform_category: listing.category } : {}),
        ...(listing.bedrooms != null ? { platform_bedrooms: String(listing.bedrooms) } : {}),
        ...(listing.bathrooms != null ? { platform_bathrooms: String(listing.bathrooms) } : {}),
      },
    }));

    console.log(
      `  🚀 [AI Batch ${Math.floor(i / LLM_BATCH_SIZE) + 1}/${Math.ceil(candidates.length / LLM_BATCH_SIZE)}] Rewriting ${chunk.length} listings with Gemini...`,
    );
    try {
      const batchResult = await extractListingsBatchWithLLM(
        batchInput,
        KHMER24_EXTRACTION_HINTS,
        options.onAttempt ? (id, attempt) => options.onAttempt!(candidates[Number(id)]!.originalIndex, attempt) : undefined,
        options.onRetry ? (id, retryAt) => options.onRetry!(candidates[Number(id)]!.originalIndex, retryAt) : undefined,
      );
      for (const [id, llm] of batchResult) {
        llmResults.set(Number(id), llm);
      }
    } catch (err: unknown) {
      console.warn(`  ⚠️ [AI Batch] Failed, falling back to original text for this chunk: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const enriched: RawListing[] = [];
  const fallbackDescription = (listing: RawListing, sourceBody: string | undefined, values: {
    propertyType?: string | null; category?: string | null;
    bedrooms?: number | string | null; bathrooms?: number | string | null;
  } = {}) => factualListingFallback({
    sourceText: `${listing.source_title ?? ''}\n${sourceBody ?? ''}`,
    propertyType: values.propertyType ?? listing.property_type,
    category: values.category ?? listing.category,
    bedrooms: typeof (values.bedrooms === undefined ? listing.bedrooms : values.bedrooms) === 'number'
      ? Number(values.bedrooms === undefined ? listing.bedrooms : values.bedrooms) : null,
    bathrooms: typeof (values.bathrooms === undefined ? listing.bathrooms : values.bathrooms) === 'number'
      ? Number(values.bathrooms === undefined ? listing.bathrooms : values.bathrooms) : null,
  });
  candidates.forEach(({ listing, originalIndex, sourceBody }, idx) => {
    const llm = llmResults.get(idx);
    if (!llm) {
      const unclassified: RawListing = {
        ...listing,
        description: fallbackDescription(listing, sourceBody),
        review_status: 'pending',
        review_reason: 'LLM extraction unavailable',
        ...(options.inclusive ? { is_real_estate: null } : {}),
      };
      enriched.push(unclassified);
      if (options.inclusive) inclusiveResults.set(originalIndex, unclassified);
      return;
    }

    if (llm.is_real_estate === false || llm.category === 'land') {
      console.log(`  ⏩ [Skipped - Not Residential Real Estate] "${(listing.title ?? '').slice(0, 40)}"`);
      if (options.inclusive) {
        inclusiveResults.set(originalIndex, {
          ...listing,
          is_real_estate: false,
          review_status: 'pending',
          review_reason: llm.admission_reason || llm.canonical_facts?.rejection_reason ||
            (llm.category === 'land' ? 'Unsupported land category' : 'AI rejected as non-housing'),
          listing_facts_json: llm.canonical_facts ? JSON.stringify(llm.canonical_facts) : listing.listing_facts_json,
        });
      }
      return;
    }
    const canonicalFacts = llm.canonical_facts;
    const reviewStatus: 'approved' | 'pending' = llm.is_real_estate === true &&
      (!canonicalFacts || (canonicalFacts.price !== null && canonicalFacts.currency !== null)) ? 'approved' : 'pending';
    const reviewReason = reviewStatus === 'pending'
      ? (canonicalFacts && (canonicalFacts.price === null || canonicalFacts.price !== null && canonicalFacts.currency === null)
        ? 'Monthly rent or currency unknown'
        : llm.admission_reason || 'LLM admission decision missing or uncertain')
      : undefined;
    if (isExcessiveKhmer(llm.description_en)) {
      console.log(`  ⏩ [Skipped - Low Translation Quality] "${(listing.title ?? '').slice(0, 40)}"`);
      if (options.inclusive) {
        inclusiveResults.set(originalIndex, {
          ...listing, is_real_estate: null, review_status: 'pending',
          review_reason: 'Low English translation quality; AI admission unverified',
          listing_facts_json: llm.canonical_facts ? JSON.stringify(llm.canonical_facts) : listing.listing_facts_json,
        });
      }
      return;
    }

    const propertyType = llm.property_type ?? listing.property_type;
    // property_type is a more reliable signal than the LLM's own loose `category`
    // field or the Khmer24 browse-category the listing happened to be scraped
    // from (e.g. Khmer24's "Room for Rent" page routinely includes full
    // self-contained studios/condos/apartments). Derive category from it first.
    const category = (categoryFromPropertyType(propertyType)
      ?? (llm.category ? llm.category : listing.category)) as PropertyCategory | undefined;

    const location = khmer24SourceSangkat(listing.source_title, listing.raw_text) ?? undefined;
    const sourceText = [listing.source_title, listing.raw_text].filter(Boolean).join('\n');
    const city = location || sourceAssertsSiemReapPropertyCity(sourceText) ? 'siem_reap' : listing.city;

    const result: RawListing = {
      ...listing,
      title: llm.title_en?.trim() || listing.title,
      description: llm.description_en?.trim() || fallbackDescription(listing, sourceBody, {
        propertyType, category,
        bedrooms: canonicalFacts ? canonicalFacts.bedrooms : llm.bedrooms ?? listing.bedrooms,
        bathrooms: canonicalFacts ? canonicalFacts.bathrooms : llm.bathrooms ?? listing.bathrooms,
      }),
      // Explicit rent in post text wins over conflicting platform metadata.
      // Retain structured platform price only when the canonical text has none.
      price: canonicalFacts ? canonicalFacts.price != null && canonicalFacts.currency ? canonicalFacts.price : undefined
        : listing.price ?? llm.price ?? undefined,
      currency: canonicalFacts ? canonicalFacts.currency ?? undefined : listing.currency,
      // (llm.category === 'land' already handled above.)
      category,
      city,
      bedrooms: canonicalFacts ? canonicalFacts.bedrooms ?? undefined : llm.bedrooms ?? listing.bedrooms,
      bathrooms: canonicalFacts ? canonicalFacts.bathrooms ?? undefined : llm.bathrooms ?? listing.bathrooms,
      deposit: canonicalFacts ? canonicalFacts.deposit_amount ?? undefined : llm.deposit ?? listing.deposit,
      min_lease: canonicalFacts ? canonicalFacts.min_lease_months ?? undefined : llm.min_lease ?? listing.min_lease,
      has_pool: canonicalFacts ? canonicalFacts.has_pool : llm.has_pool ?? listing.has_pool,
      location,
      // Source map links are extracted from the matching Khmer24 post or an
      // explicit property-labelled link in the original text. AI landmarks
      // must not turn into a false "exact property" map pin.
      maps_url: listing.maps_url || undefined,
      property_type: propertyType,
      electricity: canonicalFacts ? llm.electricity ?? undefined : llm.electricity ?? listing.electricity,
      water: canonicalFacts ? llm.water ?? undefined : llm.water ?? listing.water,
      cleaning: canonicalFacts ? llm.cleaning ?? undefined : llm.cleaning ?? listing.cleaning,
      restrictions: canonicalFacts ? llm.restrictions : (llm.restrictions && llm.restrictions.length > 0) ? llm.restrictions : listing.restrictions,
      pet_friendly: canonicalFacts ? llm.pet_friendly : llm.pet_friendly ?? listing.pet_friendly,
      marketing_landmarks: canonicalFacts ? canonicalFacts.marketing_landmarks :
        (llm.marketing_landmarks && llm.marketing_landmarks.length > 0) ? llm.marketing_landmarks : listing.marketing_landmarks,
      amenities: canonicalFacts ? canonicalFacts.discovered_amenities :
        (llm.discovered_amenities && llm.discovered_amenities.length > 0) ? llm.discovered_amenities : listing.amenities,
      review_status: reviewStatus,
      review_reason: reviewReason,
      is_real_estate: llm.is_real_estate,
      deposit_months: canonicalFacts ? canonicalFacts.deposit_months ?? undefined : listing.deposit_months,
      listing_facts_json: canonicalFacts ? JSON.stringify({ ...canonicalFacts,
        sangkat: location ?? null, explicit_location: location ?? null,
      }) : listing.listing_facts_json,
    };
    enriched.push(result);
    if (options.inclusive) inclusiveResults.set(originalIndex, result);
  });

  console.log(`  ✅ AI enrichment complete: ${enriched.length}/${listings.length} listings kept (rewritten to English).`);
  return options.inclusive
    ? listings.map((listing, index) => inclusiveResults.get(index) ?? {
      ...listing, description: fallbackDescription(listing, listing.raw_text),
      is_real_estate: null, review_status: 'pending', review_reason: 'LLM extraction unavailable',
    })
    : enriched;
}

// ─── Backward-compatible stubs (used in tests) ───────────────────────────────

/** @deprecated Superseded by the Playwright scraper. Kept for test imports. */
export function parseKhmer24DetailHtml(
  _html: string,
  detailUrl: string,
  category: PropertyCategory,
  city: 'siem_reap' | 'phnom_penh' = 'siem_reap',
): RawListing | null {
  return {
    title: '', description: '', price: undefined, currency: 'USD',
    type: 'rent', category, location: 'Siem Reap', city,
    photos: [], url: detailUrl, source_url: detailUrl,
  };
}

/** Converts thumbnail CDN URL to full-resolution. Retained for test compatibility. */
export function toHighResImageUrl(url: string): string {
  if (!url) return '';
  return url.replace(/\/thumbs\//i, '/uploads/').replace(/\/s\//i, '/l/').replace(/\/m\//i, '/l/');
}

// ─── Freshness Sweep ──────────────────────────────────────────────────────────
// Re-checks stored Khmer24 ads and deactivates ones whose source page is gone.

export function classifyKhmer24PageLiveness(html: string): 'alive' | 'dead' | 'unknown' {
  return classifyKhmer24DetailLiveness(html);
}

export interface FreshnessSweepOptions {
  dryRun?: boolean;
  limit?: number;
  dbPath?: string;
}

export async function runKhmer24FreshnessSweep(
  containerInstance?: AppContainer,
  options: FreshnessSweepOptions = {},
): Promise<{ checked: number; alive: number; dead: number; unknown: number; errors: number }> {
  const container = containerInstance ?? createContainer(options.dbPath ? { dbPath: options.dbPath } : undefined);
  runMigrations(container.db);

  const all = container.propertiesRepo.getActivePropertiesByUrlPattern('%khmer24.com%');
  const targets = options.limit ? all.slice(0, options.limit) : all;

  console.log('═══════════════════════════════════════════════════════════════');
  console.log(`🧹 Khmer24 Freshness Sweep — ${targets.length} active ads to re-check${options.dryRun ? ' (DRY RUN)' : ''}`);
  console.log('═══════════════════════════════════════════════════════════════');

  let alive = 0;
  let dead = 0;
  let unknown = 0;
  let errors = 0;
  const browserHolder: { camoufox: CamoufoxBrowser | null } = { camoufox: null };

  const getBrowser = async (): Promise<Browser> => {
    if (!browserHolder.camoufox) {
      browserHolder.camoufox = await launchKhmer24Camoufox({ headless: true, devicePath: K24_DEVICE_PATH });
    }
    return browserHolder.camoufox.browser;
  };

  try {
    for (const prop of targets) {
      const url = prop.original_url;
      let verdict: 'alive' | 'dead' | 'unknown' = 'unknown';
      try {
        const browser = await getBrowser();
        const contextOptions: { storageState?: string } = {};
        const storageState = khmer24StorageState(K24_SESSION_PATH);
        if (storageState) contextOptions.storageState = storageState;
        const ctx = await browser.newContext(contextOptions);
        try {
          const page = await ctx.newPage();
          await setupRelaxedTrafficGuard(page);
          const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
          if (!response || (response.status() >= 400 && response.status() !== 404 && response.status() !== 410)) {
            throw new Error(`Khmer24 freshness HTTP ${response?.status() ?? 'no response'}`);
          }
          await checkCloudflareBlock(page, url);
          verdict = classifyKhmer24DetailLiveness(await page.content(), /-adid-(\d+)/i.exec(url)?.[1]);
        } finally {
          await ctx.close().catch(() => {});
        }
      } catch (err) {
        errors++;
        console.warn(`  ⚠️ #${prop.id} check failed: ${err instanceof Error ? err.message : err}`);
        continue;
      }

      if (verdict === 'dead') {
        dead++;
        console.log(`  🪦 #${prop.id} "${prop.title.slice(0, 45)}" — source ad gone`);
        if (!options.dryRun) {
          container.propertiesRepo.deactivateProperty(prop.id);
        }
      } else if (verdict === 'alive') {
        alive++;
      } else {
        unknown++;
        console.log(`  ❓ #${prop.id} "${prop.title.slice(0, 45)}" — inconclusive page, kept active`);
      }
    }
  } finally {
    if (browserHolder.camoufox) await browserHolder.camoufox.close().catch(() => {});
  }

  console.log('\n📊 Freshness summary:');
  console.log(`   Checked  : ${targets.length}`);
  console.log(`   ✅ Alive   : ${alive}`);
  console.log(`   🪦 Dead    : ${dead}${options.dryRun ? ' (dry run — nothing deactivated)' : ' → deactivated'}`);
  console.log(`   ❓ Unknown : ${unknown}`);
  console.log(`   ⚠️ Errors  : ${errors}`);

  return { checked: targets.length, alive, dead, unknown, errors };
}

// ─── Main Ingestion Runner ────────────────────────────────────────────────────

export interface RunKhmer24Options {
  limitListings?: number;
  /** Khmer24 last-14-days feed + strict original publication date cutoff. */
  days?: 2 | 14;
  noEnrich?: boolean;
  targetIndex?: number;
  dumpRaw?: string;
  dbPath?: string;
  shadowOnly?: boolean;
  /** Mac-only collection: queue raw listings and let the VPS enrich and ingest. */
  remote?: boolean;
}

export async function runKhmer24Scraper(
  containerInstance?: AppContainer,
  options: RunKhmer24Options = {},
): Promise<{
  totalScraped: number;
  inserted: number;
  duplicates: number;
  errors: number;
}> {
  console.log('═══════════════════════════════════════════════════════════════');
  console.log('🤖 Khmer24 Scraper (Camoufox + Nuxt SSR + AI-First) — HomEasy');
  console.log('═══════════════════════════════════════════════════════════════');

  if (options.remote && (options.dbPath || options.noEnrich || options.dumpRaw || containerInstance)) {
    throw new Error('--remote cannot be combined with local database, --no-enrich or --dump-raw options');
  }
  if (options.remote && process.env.HOMEASY_DEPLOYMENT_ROLE === 'vps') {
    throw new Error('Remote Khmer24 collection must run on the Mac, not the VPS');
  }
  const container = options.remote ? undefined : (containerInstance ?? createContainer(options.dbPath ? { dbPath: options.dbPath } : undefined));
  if (container) {
    runMigrations(container.db);
    // Canonical ingestion is the normal local path; never write legacy inventory.
  }
  const legacySnapshot = container ? snapshotLegacyProperties(container.db) : undefined;
  if (container) {
    installLegacyPropertiesWriteGuard(container.db);
  }

  const targets = options.targetIndex !== undefined
    ? KHMER24_TARGETS.filter((_, i) => i === options.targetIndex)
    : KHMER24_TARGETS;
  if (targets.length === 0) throw new Error(`Unknown Khmer24 target index: ${options.targetIndex}`);

  let totalScraped = 0;
  let totalInserted = 0;
  let totalDuplicates = 0;
  let totalErrors = 0;
  const maxListings = options.limitListings ?? (options.days !== undefined ? 250 : 10);

  try {
    if (options.remote) {
      const { flushKhmer24Outbox } = await import('./khmer24-outbox');
      try {
        await flushKhmer24Outbox(); // Retry previously saved batches before collecting new ones.
      } catch (err: unknown) {
        // Collection can still continue offline: each new batch is durably queued
        // before any delivery attempt, and will be retried on the next flush.
        totalErrors++;
        console.warn('  ⚠️ Earlier Khmer24 batches remain queued:', err instanceof Error ? err.message : String(err));
      }
      console.log('  📤 Remote mode: Mac collects, VPS enriches/deduplicates; no local SQLite writes');
    }
    for (const target of targets) {
      try {
        const rawListings = await scrapeTargetWithRecovery(target, maxListings, undefined, options.days);
        totalScraped += rawListings.length;

        if (options.dumpRaw) {
          fs.writeFileSync(options.dumpRaw, JSON.stringify(rawListings, null, 2), 'utf8');
          console.log(`  💾 Dumped ${rawListings.length} raw listings to ${options.dumpRaw}`);
          continue;
        }

        if (options.remote) {
          const { submitKhmer24Listings } = await import('./khmer24-outbox');
          const result = await submitKhmer24Listings(rawListings);
          totalInserted += result.newSourceItems;
          totalDuplicates += result.unchangedSourceItems;
          totalErrors += result.errors.length;
          console.log(`  📤 VPS canonical ingest [${target.name}]: scraped=${rawListings.length}, new=${result.newSourceItems}, updated=${result.updatedSourceItems}, unchanged=${result.unchangedSourceItems}`);
        } else if (container) {
          // Lazy load to share the same VPS/local processing logic without a module cycle.
          const { ingestKhmer24Listings } = await import('./khmer24-ingestion');
          const result = await ingestKhmer24Listings(container, rawListings, options.noEnrich);
          totalInserted += result.newSourceItems;
          totalDuplicates += result.unchangedSourceItems;
          totalErrors += result.errors.length;
          console.log(`  📥 Canonical ingestion [${target.name}]: received=${result.inputItems}, new=${result.newSourceItems}, changed=${result.updatedSourceItems}, unchanged=${result.unchangedSourceItems}, errors=${result.errors.length}`);
        }
      } catch (err: unknown) {
        if (err instanceof Khmer24SessionExpiredError) {
          console.error(`💥 Khmer24 session expired or Cloudflare 403 blocked: ${err.message}`);
          if (container) await container.notifierService.notifyAdmins(
            '⚠️ Khmer24 session expired or Cloudflare 403 blocked. Check access or run `npm run k24:login`',
          ).catch(() => {});
          totalErrors++;
          break; // Halt Khmer24 loop on CF block
        } else {
          totalErrors++;
          console.error(`💥 Error processing Khmer24 target [${target.name}]:`, err instanceof Error ? err.message : String(err));
        }
      }
    }
  } catch (err: unknown) {
    totalErrors++;
    console.error('💥 Fatal scraper error:', err instanceof Error ? err.message : String(err));
  } finally {
    if (container) {
      await container.notifierService.flushNotificationQueue().catch((err) => console.error('[Notifier] Flush error:', err));
      if (legacySnapshot) assertLegacyPropertiesUnchanged(container.db, legacySnapshot);
    }
  }

  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('📊 Summary:');
  console.log(`   Total Scraped : ${totalScraped}`);
  console.log(`   ✅ Inserted   : ${totalInserted}`);
  console.log(`   🔁 Duplicates : ${totalDuplicates}`);
  console.log(`   ❌ Errors     : ${totalErrors}`);
  console.log('═══════════════════════════════════════════════════════════════\n');

  return { totalScraped, inserted: totalInserted, duplicates: totalDuplicates, errors: totalErrors };
}

// ─── CLI entry point ──────────────────────────────────────────────────────────
if (require.main === module) {
  const args = process.argv.slice(2);
  const options: RunKhmer24Options = {};
  let freshness = false;
  const freshnessOptions: FreshnessSweepOptions = {};

  for (const arg of args) {
    if (arg.startsWith('--limit-listings=')) {
      const n = parseInt(arg.replace('--limit-listings=', ''), 10);
      if (!isNaN(n) && n > 0) options.limitListings = n;
    } else if (arg.startsWith('--days=')) {
      if (arg !== '--days=14') throw new Error('Only --days=14 is currently supported');
      options.days = 14;
    } else if (arg.startsWith('--target=')) {
      const n = parseInt(arg.replace('--target=', ''), 10);
      if (!isNaN(n)) options.targetIndex = n;
    } else if (arg === '--no-enrich') {
      options.noEnrich = true;
    } else if (arg === '--remote') {
      options.remote = true;
    } else if (arg === '--shadow') {
      // Backward-compatible no-op: Khmer24 always writes through canonical ingestion.
    } else if (arg === '--freshness') {
      freshness = true;
    } else if (arg === '--dry-run') {
      freshnessOptions.dryRun = true;
    } else if (arg.startsWith('--freshness-limit=')) {
      const n = parseInt(arg.replace('--freshness-limit=', ''), 10);
      if (!isNaN(n) && n > 0) freshnessOptions.limit = n;
    } else if (arg.startsWith('--dump-raw=')) {
      options.dumpRaw = arg.replace('--dump-raw=', '');
    } else if (arg.startsWith('--db-path=')) {
      options.dbPath = arg.replace('--db-path=', '');
      freshnessOptions.dbPath = options.dbPath;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: ts-node src/modules/parser/khmer24.scraper.ts [--remote] [--days=14] [--target=N] [--limit-listings=N] [--no-enrich] [--shadow (legacy no-op)] [--dump-raw=path.json] [--db-path=path.db] [--freshness] [--dry-run] [--freshness-limit=N]');
      process.exit(0);
    }
  }

  if (freshness && options.remote) throw new Error('--freshness cannot be combined with --remote');
  const runner = freshness
    ? runKhmer24FreshnessSweep(undefined, freshnessOptions)
    : runKhmer24Scraper(undefined, options);

  runner.then((result) => process.exit(result.errors > 0 ? 1 : 0)).catch((err) => {
    console.error('💥 Fatal:', err);
    process.exit(1);
  });
}
