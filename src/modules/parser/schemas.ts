import { z } from 'zod';

// ─── Raw payload (external / unvalidated input) ───────────────────────────────

/**
 * Permissive schema for raw inbound listing data.
 */
export const RawListingSchema = z.object({
  title: z.string().optional(),
  description: z.string().optional(),
  price: z.union([z.string(), z.number()]).optional(),
  currency: z.string().optional(),
  /** Asking price read directly from the Khmer24 detail page before AI enrichment. */
  source_price: z.number().positive().optional(),
  source_price_currency: z.enum(['USD', 'KHR']).optional(),
  source_price_origin: z.enum(['khmer24_json_ld_offer', 'khmer24_dom_header']).optional(),
  /** Address read from the platform, with its actual semantic origin. */
  source_location: z.string().optional(),
  source_location_origin: z.enum(['khmer24_json_ld_seller_address']).optional(),
  type: z.string().optional(),
  category: z.enum(['apartment', 'house', 'room', 'hotel']).or(z.string()).nullish(),
  bedrooms: z.union([z.string(), z.number()]).optional(),
  bathrooms: z.union([z.string(), z.number()]).optional(),
  deposit: z.union([z.string(), z.number()]).optional(),
  min_lease: z.union([z.string(), z.number()]).optional(),
  has_pool: z.union([z.boolean(), z.number(), z.string(), z.null()]).optional(),
  location: z.string().optional(),
  city: z.string().optional(),
  maps_url: z.string().optional(),
  /** Original, explicitly labelled map URL used to validate a resolved Facebook map. */
  source_map_url: z.string().optional(),
  source_url: z.string().optional(),
  photos: z.array(z.string()).optional().default([]),
  phone: z.string().optional(),
  telegram_contact: z.string().optional(),
  url: z.string().optional(),
  posted_at: z.string().optional(),
  latitude: z.union([z.string(), z.number()]).optional(),
  longitude: z.union([z.string(), z.number()]).optional(),
  // LLM-extracted fields passed through from parseFacebookPostText
  property_type: z.string().optional(),
  electricity: z.string().optional(),
  water: z.string().optional(),
  cleaning: z.string().optional(),
  restrictions: z.array(z.string()).optional(),
  pet_friendly: z.union([z.boolean(), z.number(), z.string(), z.null()]).optional(),
  amenities: z.array(z.string()).optional(),
  marketing_landmarks: z.array(z.string()).optional(),
  /** Original post text before AI normalization — preserved for re-parsing. */
  raw_text: z.string().optional(),
  /** Verbatim page heading, captured before AI translates or rewrites the title. */
  source_title: z.string().optional(),
  /** Acquisition path declared by the Khmer24 collector for the original heading and body. */
  source_text_origin: z.enum(['khmer24_json_ld_product', 'khmer24_dom_detail']).optional(),
  /** Stable numeric Facebook post ID from structured platform data. */
  facebook_post_id: z.string().regex(/^\d+$/).optional(),
  /** Structured price from platform metadata (e.g. FB GroupCommerceProductItem). */
  price_hint: z.number().optional(),
  price_hint_currency: z.string().optional(),
  /** Structured location text from platform metadata (e.g. FB commerce attachment). */
  commerce_location: z.string().optional(),
  review_status: z.enum(['approved', 'pending']).optional(),
  review_reason: z.string().optional(),
  /** LLM admission decision: true=residential real estate, false=not real estate, missing/null=uncertain. */
  is_real_estate: z.boolean().nullish(),
  /** Deposit expressed as a number of monthly rent payments, kept separate from amount. */
  deposit_months: z.union([z.string(), z.number()]).optional(),
  /** Lossless canonical extraction; legacy display columns are only a projection. */
  listing_facts_json: z.string().optional(),
});

export type RawListing = z.infer<typeof RawListingSchema>;

/** Accepts either a single listing or an array (for bulk import). */
export const BulkImportSchema = z.union([RawListingSchema, z.array(RawListingSchema)]);

// ─── Normalised / clean property ─────────────────────────────────────────────

export const CleanPropertySchema = z.object({
  title: z.string(),
  description: z.string(),
  price: z.number(),
  currency: z.enum(['USD', 'KHR']).default('USD'),
  type: z.enum(['rent', 'sale']),
  category: z.enum(['apartment', 'house', 'room', 'hotel']).nullable().default(null),
  property_type: z.string().nullable().default(null),
  bedrooms: z.number().nullable(),
  bathrooms: z.number().nullable(),
  deposit: z.number().nullable().default(null),
  min_lease: z.number().nullable().default(null),
  has_pool: z.boolean().nullable().default(null),
  location: z.string(),
  city: z.enum(['siem_reap', 'phnom_penh']),
  photos: z.array(z.string()),
  direct_contact: z.object({
    phone: z.string().optional(),
    telegram: z.string().optional(),
    whatsapp: z.string().optional(),
  }),
  maps_url: z.string().nullable().default(null),
  source_url: z.string().nullable().default(null),
  original_url: z.string(),
  posted_at: z.string().nullable().default(null),
  image_phash: z.string().nullable().default(null),
  image_phashes: z.array(z.string()).default([]),
  electricity: z.string().nullable().default(null),
  water: z.string().nullable().default(null),
  cleaning: z.string().nullable().default(null),
  restrictions: z.array(z.string()).default([]),
  pet_friendly: z.boolean().nullable().default(null),
  amenities: z.array(z.string()).default([]),
  primary_landmark: z.string().nullable().default(null),
  landmarks: z.array(z.string()).default([]),
  marketing_landmarks: z.array(z.string()).default([]),
  latitude: z.number().nullable().default(null),
  longitude: z.number().nullable().default(null),
  raw_text: z.string().nullable().default(null),
  listing_facts_json: z.string().nullable().default(null),
  parse_warnings: z.array(z.string()).default([]),
  review_status: z.enum(['approved', 'pending']).default('approved'),
  review_reason: z.string().nullable().default(null),
});

export type CleanProperty = z.infer<typeof CleanPropertySchema>;

// ─── Ingest result ────────────────────────────────────────────────────────────

export interface IngestResult {
  status: 'inserted' | 'duplicate' | 'error';
  propertyId?: number;
  duplicateOfId?: number;
  hash?: string;
  image_phash?: string | null;
  image_phashes?: string[];
  reason?: string;
  error?: string;
}

export interface BulkIngestResult {
  total: number;
  inserted: number;
  duplicates: number;
  errors: number;
  results: IngestResult[];
}
