/** Shared source eligibility for durable retry selection and attribution retention.
 * The source_items table must use the alias s. */
export const RETRY_ELIGIBLE_SOURCE = `s.source_type IN ('FACEBOOK_GROUP','KHMER24')
  AND (s.classification IS NULL OR s.classification='UNCLASSIFIED')
  AND CASE WHEN json_valid(s.raw_payload_json) THEN COALESCE(
    json_extract(s.raw_payload_json,'$.listing.review_reason')='LLM extraction unavailable'
    OR json_extract(s.raw_payload_json,'$.processingError')='LLM extraction unavailable'
    OR (s.source_type='FACEBOOK_GROUP' AND json_extract(s.raw_payload_json,'$.listing.review_reason')='LLM admission decision missing or uncertain'
      AND json_extract(s.raw_payload_json,'$.listing.listing_facts_json') IS NULL), 0) ELSE 0 END`;
