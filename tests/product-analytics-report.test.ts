import { DatabaseSync } from 'node:sqlite';
import { buildProductAnalyticsReport } from '../src/services/product-analytics-report';

describe('product analytics report', () => {
  it('counts distinct people per stage and campaign without adding repeat events or mixing sources', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE usage_events (id INTEGER PRIMARY KEY, telegram_id INTEGER, event_type TEXT, metadata TEXT, created_at TEXT)');
    const insert = db.prepare('INSERT INTO usage_events (telegram_id,event_type,metadata,created_at) VALUES (?,?,?,?)');
    const add = (id: number, type: string, meta: object, time: string) => insert.run(id, type, JSON.stringify(meta), time);
    add(1, 'bot_command', { command: '/start', source: 'facebook', campaign: 'group' }, '2026-12-20T12:00:00Z');
    add(1, 'listing_view', { bot_start_source: 'facebook', bot_start_campaign: 'group', listing_public_ref: 'HM-1' }, '2026-12-20T12:01:00Z');
    add(1, 'listing_view', { bot_start_source: 'facebook', bot_start_campaign: 'group', listing_public_ref: 'HM-1' }, '2026-12-20T12:02:00Z');
    add(1, 'telegram_contact_dispatched', { bot_start_source: 'facebook', bot_start_campaign: 'group', listing_public_ref: 'HM-1' }, '2026-12-20T12:03:00Z');
    add(2, 'bot_command', { command: '/start', source: 'unknown' }, '2026-12-20T12:04:00Z');
    add(2, 'listing_view', { bot_start_source: 'unknown', listing_public_ref: 'HM-2' }, '2026-12-20T12:05:00Z');
    add(3, 'listing_view', { listing_public_ref: 'HM-2' }, '2026-12-19T12:05:00Z');
    add(4, 'miniapp_opened', { authenticated_attribution: true, source: 'telegram', campaign: 'mini' }, '2026-12-20T12:04:00Z');
    add(4, 'listing_view', { miniapp_start_source: 'telegram', miniapp_start_campaign: 'mini', listing_public_ref: 'HM-3' }, '2026-12-20T12:05:00Z');
    const result = buildProductAnalyticsReport(db, '2026-12-20', '2026-12-20');
    expect(result.campaigns).toEqual([
      { source: 'facebook', campaign: 'group', starts: 1, viewers: 1, contactUsers: 1 },
      { source: 'unknown', campaign: null, starts: 1, viewers: 2, contactUsers: 0 },
    ]);
    expect(result.listings).toEqual([
      { listing: 'HM-1', views: 2, viewers: 1, contactUsers: 1 },
      { listing: 'HM-2', views: 1, viewers: 1, contactUsers: 0 },
      { listing: 'HM-3', views: 1, viewers: 1, contactUsers: 0 },
    ]);
    expect((result as unknown as { miniappCampaigns: unknown[] }).miniappCampaigns).toEqual([
      { source: 'telegram', campaign: 'mini', starts: 1, viewers: 1, contactUsers: 0 },
      { source: 'unknown', campaign: null, starts: 0, viewers: 2, contactUsers: 1 },
    ]);
    db.close();
  });

  it('does not print untrusted campaign or listing values that may contain personal data', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE usage_events (id INTEGER PRIMARY KEY, telegram_id INTEGER, event_type TEXT, metadata TEXT, created_at TEXT)');
    db.prepare('INSERT INTO usage_events (telegram_id,event_type,metadata,created_at) VALUES (?,?,?,?)').run(1, 'listing_view', JSON.stringify({ bot_start_source: 'alice@example.com', listing_public_ref: '+85512345678' }), '2026-12-20T12:00:00Z');
    const result = buildProductAnalyticsReport(db, '2026-12-20', '2026-12-20');
    expect(JSON.stringify(result)).not.toMatch(/alice|85512345678/);
    expect(result.campaigns[0]?.source).toBe('unknown');
    db.close();
  });
});
