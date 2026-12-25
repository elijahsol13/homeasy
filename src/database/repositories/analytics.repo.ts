import type { DatabaseSync } from 'node:sqlite';
import { PostHog } from 'posthog-node';
import { env } from '../../config/env';

export interface UsageEventRecord {
  id?: number;
  user_id?: number | null;
  telegram_id?: number | null;
  event_type: string;
  metadata: string;
  created_at?: string;
}

export interface AnalyticsSummary {
  activeUsers: number;
  totalEvents: number;
  eventBreakdown: Record<string, number>;
}

export class AnalyticsRepository {
  private posthog: PostHog | null = null;

  constructor(private readonly db: DatabaseSync) {
    const apiKey = env.POSTHOG_API_KEY || process.env.POSTHOG_API_KEY;
    if (apiKey) {
      try {
        this.posthog = new PostHog(apiKey, {
          host: env.POSTHOG_HOST || process.env.POSTHOG_HOST || 'https://eu.i.posthog.com',
          flushAt: 10,
          flushInterval: 5000,
        });
      } catch (err) {
        console.warn('[Analytics] Failed to initialize PostHog client:', err);
      }
    }
  }

  /**
   * Tracks an analytical event synchronously to SQLite and asynchronously to PostHog.
   */
  trackEvent(event: {
    userId?: number | null;
    telegramId?: number | null;
    eventType: string;
    metadata?: Record<string, unknown>;
  }): void {
    const metadata = { ...event.metadata };
    if (event.telegramId && ['listing_view', 'interest_created', 'contact_granted', 'telegram_contact_dispatched'].includes(event.eventType)) {
      try {
        const start = this.db.prepare(`
          SELECT metadata FROM usage_events
          WHERE telegram_id = ? AND event_type = 'bot_command'
            AND (json_extract(metadata, '$.command') = '/start'
              OR json_extract(metadata, '$.command') LIKE '/start@%')
            AND datetime(created_at) >= datetime('now', '-7 days')
          ORDER BY id DESC LIMIT 1
        `).get(event.telegramId) as unknown as { metadata: string } | undefined;
        const attribution = start ? JSON.parse(start.metadata) as Record<string, unknown> : {};
        const safe = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9_-]{1,40}$/i.test(value);
        metadata.bot_start_source = safe(attribution.source) ? attribution.source : 'unknown';
        if (safe(attribution.campaign)) metadata.bot_start_campaign = attribution.campaign;
        const open = this.db.prepare(`
          SELECT metadata FROM usage_events WHERE telegram_id = ? AND event_type = 'miniapp_opened'
            AND json_extract(metadata, '$.authenticated_attribution') = 1
            AND datetime(created_at) >= datetime('now', '-7 days')
          ORDER BY id DESC LIMIT 1
        `).get(event.telegramId) as unknown as { metadata: string } | undefined;
        const miniapp = open ? JSON.parse(open.metadata) as Record<string, unknown> : {};
        if (safe(miniapp.source)) metadata.miniapp_start_source = miniapp.source;
        if (safe(miniapp.campaign)) metadata.miniapp_start_campaign = miniapp.campaign;
      } catch {
        metadata.bot_start_source = 'unknown';
      }
    }
    const metaStr = JSON.stringify(metadata);

    try {
      this.db.prepare(`
        INSERT INTO usage_events (user_id, telegram_id, event_type, metadata)
        VALUES (?, ?, ?, ?)
      `).run(
        event.userId ?? null,
        event.telegramId ?? null,
        event.eventType,
        metaStr,
      );
    } catch (err) {
      console.warn('[Analytics] SQLite trackEvent error:', err);
    }

    if (this.posthog && event.telegramId) {
      try {
        this.posthog.capture({
          distinctId: String(event.telegramId),
          event: event.eventType,
          properties: {
            ...metadata,
            userId: event.userId,
          },
        });
      } catch (err) {
        console.warn('[Analytics] PostHog capture error:', err);
      }
    }
  }

  /**
   * Flushes pending events and gracefully shuts down the PostHog client.
   */
  async shutdown(): Promise<void> {
    if (this.posthog) {
      try {
        await this.posthog.shutdown();
      } catch (err) {
        console.warn('[Analytics] Error shutting down PostHog client:', err);
      }
    }
  }

  /**
   * Returns active users count and event breakdown for the given hours window.
   */
  getSummary(hoursBack: number): AnalyticsSummary {
    const userRow = this.db.prepare(`
      SELECT COUNT(DISTINCT COALESCE(telegram_id, user_id)) as activeCount
      FROM usage_events
      WHERE datetime(created_at) >= datetime('now', '-' || ? || ' hours')
    `).get(hoursBack) as unknown as { activeCount: number };

    const activeUsers = Number(userRow?.activeCount ?? 0);

    const eventRows = this.db.prepare(`
      SELECT event_type, COUNT(*) as count
      FROM usage_events
      WHERE datetime(created_at) >= datetime('now', '-' || ? || ' hours')
      GROUP BY event_type
    `).all(hoursBack) as unknown as { event_type: string; count: number }[];

    const eventBreakdown: Record<string, number> = {};
    let totalEvents = 0;

    for (const r of eventRows) {
      const c = Number(r.count);
      eventBreakdown[r.event_type] = c;
      totalEvents += c;
    }

    return {
      activeUsers,
      totalEvents,
      eventBreakdown,
    };
  }

  /**
   * Gets distinct active users in the past 24 hours.
   */
  get24hActiveUsersCount(): number {
    const row = this.db.prepare(`
      SELECT COUNT(DISTINCT COALESCE(telegram_id, user_id)) as count
      FROM usage_events
      WHERE datetime(created_at) >= datetime('now', '-24 hours')
    `).get() as unknown as { count: number };

    return Number(row?.count ?? 0);
  }

  /**
   * Counts events of a given type whose JSON metadata matches all key/value filters.
   * Supports string, number, and boolean values. Values are matched exactly.
   */
  countEvents(eventType: string, metadataFilter: Record<string, string | number | boolean | null>): number {
    const filters = Object.entries(metadataFilter).filter(([, v]) => v !== undefined);
    const whereClauses = ['event_type = ?'];
    const params: (string | number)[] = [eventType];

    for (const [key, value] of filters) {
      whereClauses.push(`json_extract(metadata, '$.${key}') = ?`);
      params.push(String(value));
    }

    const row = this.db.prepare(`
      SELECT COUNT(*) as count
      FROM usage_events
      WHERE ${whereClauses.join(' AND ')}
    `).get(...params) as unknown as { count: number };

    return Number(row?.count ?? 0);
  }

  /**
   * Lists usage events optionally filtered by type and/or metadata key/value pairs.
   */
  listEvents(options: {
    eventTypeIn?: string[];
    metadataFilter?: Record<string, string | number | boolean | null>;
    limit?: number;
  }): Array<{ id: number; event_type: string; telegram_id: number | null; metadata: string; created_at: string }> {
    const { eventTypeIn, metadataFilter, limit = 100 } = options;
    const whereClauses: string[] = [];
    const params: (string | number)[] = [];

    if (eventTypeIn && eventTypeIn.length > 0) {
      whereClauses.push(`event_type IN (${eventTypeIn.map(() => '?').join(', ')})`);
      params.push(...eventTypeIn);
    }

    if (metadataFilter) {
      for (const [key, value] of Object.entries(metadataFilter)) {
        if (value === undefined || value === null) continue;
        whereClauses.push(`json_extract(metadata, '$.${key}') = ?`);
        params.push(String(value));
      }
    }

    const where = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`
      SELECT id, event_type, telegram_id, metadata, created_at
      FROM usage_events
      ${where}
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(...params, limit) as unknown as Array<{ id: number; event_type: string; telegram_id: number | null; metadata: string; created_at: string }>;

    return rows ?? [];
  }
}

