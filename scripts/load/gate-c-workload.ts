/**
 * Gate C item — realistic isolated workload harness (500–1000 users).
 *
 * LOCAL-ONLY: temporary fixture DB under os.tmpdir(), buildApiServer over an
 * ephemeral TCP port (no startApiServer workers, no VPS/production contact,
 * no paid services, no writes under data/).
 *
 * Usage:
 *   LISTING_READ_PATH=canonical POSTHOG_API_KEY= npx ts-node scripts/load/gate-c-workload.ts
 *   (omit LISTING_READ_PATH for legacy mode; defaults to legacy)
 *
 * Phases:
 *   1. steady  — N virtual users (unique X-Forwarded-For → per-user rate bucket,
 *                same keying as production behind Cloudflare with trustProxy),
 *                realistic TMA session mix, think times, concurrent worker pool.
 *   2. burst   — C simultaneous catalog requests from distinct IPs.
 *   3. limiter — sequential over-limit requests from one IP → 429 characterization.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

process.env.NODE_ENV = process.env.NODE_ENV === 'production' ? 'development' : (process.env.NODE_ENV ?? 'development');
process.env.POSTHOG_API_KEY = process.env.POSTHOG_API_KEY ?? '';

import { createDatabase } from '../../src/database/db';
import { runMigrations } from '../../src/database/migrate';
import { createContainer } from '../../src/container';
import { buildApiServer } from '../../src/modules/api/server';
import { SourceIngestionRepository } from '../../src/database/repositories/source-ingestion.repo';

// ── Configuration ─────────────────────────────────────────────────────────────
const arg = (name: string, fallback: number): number => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? Number(hit.split('=')[1]) : fallback;
};
const USERS = arg('users', 1000);
const WORKERS = arg('workers', 64);
const BURST = arg('burst', 200);
const READ_MODE = process.env.LISTING_READ_PATH === 'canonical' ? 'canonical' : 'legacy';
const CANONICAL_COUNT = arg('canonical-listings', 200);
const LEGACY_COUNT = arg('legacy-properties', 200);

const SANGKATS = ['Wat Bo', 'Sala Kamreuk', 'Svay Dangkum', 'Slakram', 'Chreav', 'Wat Damnak', 'Bakong', 'Pradak'];
const CATEGORIES = ['apartment', 'house', 'room'];

interface Rec { endpoint: string; status: number; ms: number; ok: boolean }
const records: Rec[] = [];

const percentile = (sorted: number[], p: number): number => {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
};

const latencyStats = (recs: Rec[]) => {
  const ms = recs.map((r) => r.ms).sort((a, b) => a - b);
  const statusCounts: Record<string, number> = {};
  for (const r of recs) {
    const bucket = r.status === 0 ? 'ERR' : String(r.status);
    statusCounts[bucket] = (statusCounts[bucket] ?? 0) + 1;
  }
  return {
    count: recs.length,
    statusCounts,
    avgMs: Math.round((ms.reduce((a, b) => a + b, 0) / Math.max(1, ms.length)) * 10) / 10,
    p50: Math.round(percentile(ms, 50) * 10) / 10, p90: Math.round(percentile(ms, 90) * 10) / 10, p95: Math.round(percentile(ms, 95) * 10) / 10,
    p99: Math.round(percentile(ms, 99) * 10) / 10, max: Math.round((ms[ms.length - 1] ?? 0) * 10) / 10,
  };
};

// ── Fixture seeding ───────────────────────────────────────────────────────────
function seedFixtures(dbPath: string): { canonicalIds: number[]; canonicalRefs: string[]; legacyIds: number[]; seedMs: number } {
  const t0 = Date.now();
  const db = createDatabase(dbPath);
  runMigrations(db);

  const sourceRepo = new SourceIngestionRepository(db);
  const sourceId = sourceRepo.upsertSource({
    sourceType: 'FACEBOOK_GROUP', externalSourceId: 'gate-c-load-fixture', name: 'Gate C load fixture',
  });

  const insertSource = db.prepare(`INSERT INTO source_items
    (id,source_registry_id,source_type,external_id,raw_text,raw_payload_json,classification)
    VALUES (?,?,'FACEBOOK_GROUP',?,'For rent in Siem Reap','{}','HOUSING_SUPPLY')`);
  const insertListing = db.prepare(`INSERT INTO canonical_listings
    (id,public_ref,status,availability_status,price,currency,title,category,city,sangkat,explicit_location,first_seen_at,last_seen_at,primary_source_occurrence_id,listing_facts_json)
    VALUES (?,?,'active','available',?,'USD',?,?,'siem_reap',?,'  ','2026-12-20','2026-12-24',?,'{"offer_type":"rent"}')`);
  const insertOccurrence = db.prepare(`INSERT INTO canonical_listing_source_occurrences
    (id,source_item_id,listing_id,source_registry_id,first_seen_at,last_seen_at,is_current)
    VALUES (?,?,?,?,'2026-12-20','2026-12-24',1)`);
  const approve = db.prepare("INSERT INTO canonical_listing_moderation(listing_id,review_status) VALUES (?,'approved')");
  const insertAlias = db.prepare("INSERT INTO canonical_listing_aliases(namespace,alias,listing_id) VALUES (?,?,?)");

  const canonicalIds: number[] = [];
  const canonicalRefs: string[] = [];
  db.exec('BEGIN');
  for (let i = 0; i < CANONICAL_COUNT; i += 1) {
    const id = 900000 + i;
    const sangkat = SANGKATS[i % SANGKATS.length];
    const category = CATEGORIES[i % CATEGORIES.length];
    const price = 15000 + ((i * 7919) % 145001); // $150–$1600 in cents, deterministic spread
    const title = `For rent ${category} near ${sangkat}, Siem Reap`;
    insertSource.run(id, sourceId, `gate-c-load-${i}`);
    const publicRef = `lst_${String(id).padStart(32, '0')}`;
    insertListing.run(id, publicRef, price, title, category, sangkat, id);
    insertOccurrence.run(id, id, id, sourceId);
    approve.run(id);
    insertAlias.run('public_listing_ref', publicRef, id);
    insertAlias.run('canonical_listing_id', String(id), id);
    canonicalIds.push(id);
    canonicalRefs.push(publicRef);
  }
  db.exec('COMMIT');

  const insertLegacy = db.prepare(`INSERT INTO properties
    (hash,title,price,type,location,city,is_active)
    VALUES (?,?,?,?,?,?,1)`);
  const legacyIds: number[] = [];
  db.exec('BEGIN');
  for (let i = 0; i < LEGACY_COUNT; i += 1) {
    const sangkat = SANGKATS[i % SANGKATS.length];
    const category = CATEGORIES[i % CATEGORIES.length];
    const price = 15000 + ((i * 7919) % 145001);
    const res = insertLegacy.run(
      `gate-c-legacy-${i}`,
      `For rent ${category} in ${sangkat}, Siem Reap`,
      price,
      'rent',
      sangkat,
      'siem_reap',
    );
    legacyIds.push(Number(res.lastInsertRowid));
  }
  db.exec('COMMIT');

  db.close();
  return { canonicalIds, canonicalRefs, legacyIds, seedMs: Date.now() - t0 };
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'homeasy-gate-c-load-'));
  const dbPath = path.join(tmpDir, 'load.db');

  const fixture = seedFixtures(dbPath);
  const db = createDatabase(dbPath);
  const container = createContainer({ db });
  const app = await buildApiServer({ container, logger: false });
  await app.ready();
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;

  const dbBytes = () => {
    let total = 0;
    for (const suffix of ['', '-wal', '-shm']) {
      try { total += fs.statSync(dbPath + suffix).size; } catch { /* not created yet */ }
    }
    return total;
  };

  // Resource sampler
  let peakRss = 0; let peakHeap = 0; let peakLoopLag = 0;
  let lastCpu = process.cpuUsage();
  let cpuMsTotal = 0;
  const sampler = setInterval(() => {
    const mem = process.memoryUsage();
    peakRss = Math.max(peakRss, mem.rss);
    peakHeap = Math.max(peakHeap, mem.heapUsed);
    const cpu = process.cpuUsage();
    cpuMsTotal += (cpu.user + cpu.system - lastCpu.user - lastCpu.system) / 1e3;
    lastCpu = cpu;
  }, 250);
  let lastTick = Date.now();
  const lagTimer = setInterval(() => {
    peakLoopLag = Math.max(peakLoopLag, Date.now() - lastTick - 200);
    lastTick = Date.now();
  }, 200);

  const dbBytesBefore = dbBytes();
  if (process.env.LOAD_DEBUG) {
    console.error('DEBUG props:', (db.prepare('SELECT COUNT(*) c FROM properties').get() as { c: number }).c,
      'firstIds:', db.prepare('SELECT id FROM properties ORDER BY id LIMIT 3').all().map((r) => (r as { id: number }).id),
      'canonical:', (db.prepare('SELECT COUNT(*) c FROM canonical_listings').get() as { c: number }).c,
      'aliases:', (db.prepare('SELECT COUNT(*) c FROM canonical_listing_aliases').get() as { c: number }).c,
      'legacyIds0..2:', fixture.legacyIds.slice(0, 3));
  }

  // ── Phase 1: steady multi-user sessions ──────────────────────────────────
  const pickRef = (i: number) => fixture.canonicalRefs[i % fixture.canonicalRefs.length];
  const pickLegacyId = (i: number) => fixture.legacyIds[i % Math.max(1, fixture.legacyIds.length)];

  async function req(method: string, url: string, headers: Record<string, string>, body?: unknown): Promise<void> {
    const t0 = performance.now();
    let status = 0;
    let ok = false;
    try {
      const res = await fetch(base + url, {
        method,
        headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      status = res.status;
      ok = res.status >= 200 && res.status < 300;
      await res.arrayBuffer();
    } catch { status = 0; }
    records.push({ endpoint: url.split('?')[0] + (method === 'GET' ? '' : ` ${method}`), status, ms: performance.now() - t0, ok });
  }

  const think = () => new Promise((r) => setTimeout(r, 100 + Math.floor(Math.random() * 300)));

  async function userSession(userIndex: number): Promise<void> {
    const tgId = 500000000 + userIndex;
    const ip = `10.${(userIndex >> 16) & 255}.${(userIndex >> 8) & 255}.${userIndex & 255}`;
    const auth = { 'x-forwarded-for': ip, 'x-dev-telegram-id': String(tgId) };
    const anon = { 'x-forwarded-for': ip };

    await req('GET', '/health', anon);
    await req('GET', '/api/v1/filters/metadata?city=siem_reap', auth);
    await think();
    await req('GET', '/api/v1/properties?city=siem_reap&type=rent&page=1&limit=20', anon);
    if (Math.random() < 0.7) { await think(); await req('GET', '/api/v1/properties?city=siem_reap&type=rent&page=2&limit=20', anon); }
    if (Math.random() < 0.4) { await think(); await req('GET', '/api/v1/properties/map?city=siem_reap', anon); }
    if (Math.random() < 0.6) {
      await think();
      const detail = READ_MODE === 'canonical' ? pickRef(userIndex) : pickLegacyId(userIndex);
      await req('GET', `/api/v1/properties/${detail}`, anon);
    }
    if (Math.random() < 0.5) { await think(); await req('POST', `/api/v1/listings/${pickRef(userIndex)}/view`, auth, {}); }
    if (Math.random() < 0.3) { await think(); await req('POST', `/api/v1/listings/${pickRef(userIndex)}/interest`, auth, { searchContext: { city: 'siem_reap' } }); }
    if (Math.random() < 0.5) { await think(); await req('GET', '/api/v1/me', auth); }
    if (Math.random() < 0.4) { await think(); await req('GET', '/api/v1/favorites', auth); }
    if (Math.random() < 0.4) {
      await think();
      const body = READ_MODE === 'canonical' ? { publicRef: pickRef(userIndex) } : { propertyId: pickLegacyId(userIndex) };
      await req('POST', '/api/v1/favorites/toggle', auth, body);
    }
    if (Math.random() < 0.3) { await think(); await req('GET', '/api/v1/properties?city=siem_reap&type=rent&sort=price_asc&page=1&limit=20', anon); }
  }

  const steadyStart = Date.now();
  let cursor = 0;
  async function workerLoop(): Promise<void> {
    while (cursor < USERS) {
      const idx = cursor++;
      await userSession(idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(WORKERS, USERS) }, workerLoop));
  const steadyWallMs = Date.now() - steadyStart;
  const steadyRecords = records.splice(0, records.length);

  const normalize = (ep: string) => ep
    .replace(/lst_[0-9a-f]{32}/g, ':ref')
    .replace(/\/properties\/\d+/, '/properties/:id');
  const byEndpoint: Record<string, Rec[]> = {};
  for (const r of steadyRecords) {
    (byEndpoint[normalize(r.endpoint)] ??= []).push(r);
  }
  const byEndpointStats: Record<string, ReturnType<typeof latencyStats>> = {};
  for (const [ep, recs] of Object.entries(byEndpoint)) byEndpointStats[ep] = latencyStats(recs);

  // ── Phase 2: simultaneous burst from distinct IPs ────────────────────────
  const burstRecords: Rec[] = [];
  const burstStart = Date.now();
  await Promise.all(Array.from({ length: BURST }, async (_, i) => {
    const t0 = performance.now();
    await fetch(base + '/api/v1/properties?city=siem_reap&type=rent&page=1&limit=20', {
      headers: { 'x-forwarded-for': `192.168.${(i >> 8) & 255}.${i & 255}` },
    }).then(async (res) => {
      await res.arrayBuffer();
      burstRecords.push({ endpoint: 'burst:/api/v1/properties', status: res.status, ms: performance.now() - t0, ok: res.status >= 200 && res.status < 300 });
    }).catch(() => { burstRecords.push({ endpoint: 'burst:/api/v1/properties', status: 0, ms: performance.now() - t0, ok: false }); });
  }));
  const burstWallMs = Date.now() - burstStart;

  // ── Phase 3: rate-limit characterization (single IP, over limit) ─────────
  const probeIp = '172.16.0.99';
  let probe200 = 0; let probe429 = 0; let probeOther = 0;
  for (let i = 0; i < 130; i += 1) {
    const res = await fetch(base + '/health', { headers: { 'x-forwarded-for': probeIp } });
    if (res.status === 200) probe200 += 1;
    else if (res.status === 429) probe429 += 1;
    else probeOther += 1;
    await res.arrayBuffer();
  }

  // ── Collect ───────────────────────────────────────────────────────────────
  clearInterval(sampler);
  clearInterval(lagTimer);
  const dbBytesAfter = dbBytes();
  const usageEvents = (db.prepare('SELECT COUNT(*) AS c FROM usage_events').get() as { c: number }).c;
  const userRows = (db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c;
  const favRows = db.prepare("SELECT COUNT(*) AS c FROM canonical_user_favorites").get() as { c: number } | undefined;

  await app.close();
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });

  const report = {
    mode: READ_MODE,
    users: USERS,
    workers: WORKERS,
    fixture: { canonicalListings: CANONICAL_COUNT, legacyProperties: LEGACY_COUNT, seedMs: fixture.seedMs },
    steady: {
      wallMs: steadyWallMs,
      requests: steadyRecords.length,
      rps: Math.round((steadyRecords.length / (steadyWallMs / 1000)) * 10) / 10,
      ...latencyStats(steadyRecords),
      byEndpoint: byEndpointStats,
    },
    burst: { concurrent: BURST, wallMs: burstWallMs, ...latencyStats(burstRecords) },
    rateLimitProbe: { sent: 130, ok200: probe200, limited429: probe429, other: probeOther },
    resources: {
      peakRssMb: Math.round(peakRss / 1048576),
      peakHeapMb: Math.round(peakHeap / 1048576),
      cpuSecondsTotal: Math.round(cpuMsTotal) / 1000,
      peakEventLoopLagMs: peakLoopLag,
      dbBytesBefore, dbBytesAfter,
      dbBytesPerRequest: Math.round((dbBytesAfter - dbBytesBefore) / Math.max(1, steadyRecords.length + BURST + 130)),
      usageEventsRows: usageEvents,
      userRows,
      canonicalFavoriteRows: favRows?.c ?? null,
    },
  };
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => { console.error(err); process.exit(1); });