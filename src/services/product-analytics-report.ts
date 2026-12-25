import type { DatabaseSync } from 'node:sqlite';

export interface ProductAnalyticsReport {
  campaigns: Array<{ source: string; campaign: string | null; starts: number; viewers: number; contactUsers: number }>;
  miniappCampaigns: Array<{ source: string; campaign: string | null; starts: number; viewers: number; contactUsers: number }> ;
  listings: Array<{ listing: string; views: number; viewers: number; contactUsers: number }>;
}

/** Counts distinct Telegram users per stage during Cambodia calendar days; stages are not a cohort funnel. */
export function buildProductAnalyticsReport(db: DatabaseSync, from: string, to: string): ProductAnalyticsReport {
  const valid = (value: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
  if (!valid(from) || !valid(to) || from > to) throw new Error('Invalid analytics date range');
  const campaignSql = `
    WITH events AS (
      SELECT telegram_id, event_type,
        CASE WHEN event_type = 'bot_command' THEN COALESCE(json_extract(metadata, '$.source'), 'unknown')
             ELSE COALESCE(json_extract(metadata, '$.bot_start_source'), 'unknown') END AS source,
        CASE WHEN event_type = 'bot_command' THEN json_extract(metadata, '$.campaign')
             ELSE json_extract(metadata, '$.bot_start_campaign') END AS campaign
      FROM usage_events
      WHERE telegram_id IS NOT NULL AND date(created_at, '+7 hours') BETWEEN ? AND ?
        AND (event_type IN ('listing_view', 'telegram_contact_dispatched') OR
          (event_type = 'bot_command' AND (json_extract(metadata, '$.command') = '/start' OR json_extract(metadata, '$.command') LIKE '/start@%')))
    )
    , sanitized AS (
      SELECT telegram_id, event_type,
        CASE WHEN typeof(source) = 'text' AND length(source) BETWEEN 1 AND 40
          AND source NOT GLOB '*[^a-zA-Z0-9_-]*' THEN source ELSE 'unknown' END AS source,
        CASE WHEN typeof(campaign) = 'text' AND length(campaign) BETWEEN 1 AND 40
          AND campaign NOT GLOB '*[^a-zA-Z0-9_-]*' THEN campaign ELSE NULL END AS campaign
      FROM events
    )
    SELECT source, campaign,
      COUNT(DISTINCT CASE WHEN event_type = 'bot_command' THEN telegram_id END) AS starts,
      COUNT(DISTINCT CASE WHEN event_type = 'listing_view' THEN telegram_id END) AS viewers,
      COUNT(DISTINCT CASE WHEN event_type = 'telegram_contact_dispatched' THEN telegram_id END) AS contactUsers
    FROM sanitized GROUP BY source, campaign ORDER BY source, campaign
  `;
  const campaigns = db.prepare(campaignSql).all(from, to) as unknown as ProductAnalyticsReport['campaigns'];
  const miniappSql = campaignSql
    .replaceAll("event_type = 'bot_command'", "event_type = 'miniapp_opened'")
    .replaceAll("'$.bot_start_source'", "'$.miniapp_start_source'")
    .replaceAll("'$.bot_start_campaign'", "'$.miniapp_start_campaign'")
    .replace("(json_extract(metadata, '$.command') = '/start' OR json_extract(metadata, '$.command') LIKE '/start@%')", "json_extract(metadata, '$.authenticated_attribution') = 1");
  const miniappCampaigns = db.prepare(miniappSql).all(from, to) as unknown as ProductAnalyticsReport['miniappCampaigns'];
  const listings = db.prepare(`
    SELECT json_extract(metadata, '$.listing_public_ref') AS listing,
      COUNT(CASE WHEN event_type = 'listing_view' THEN 1 END) AS views,
      COUNT(DISTINCT CASE WHEN event_type = 'listing_view' THEN telegram_id END) AS viewers,
      COUNT(DISTINCT CASE WHEN event_type = 'telegram_contact_dispatched' THEN telegram_id END) AS contactUsers
    FROM usage_events WHERE date(created_at, '+7 hours') BETWEEN ? AND ?
      AND event_type IN ('listing_view', 'telegram_contact_dispatched')
      AND json_extract(metadata, '$.listing_public_ref') IS NOT NULL
    GROUP BY listing ORDER BY views DESC, listing
  `).all(from, to) as unknown as ProductAnalyticsReport['listings'];
  return { campaigns, miniappCampaigns, listings: listings.filter((row) => typeof row.listing === 'string' && /^[a-z][a-z0-9_-]{1,63}$/i.test(row.listing)) };
}
