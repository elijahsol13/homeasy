import { DatabaseSync } from 'node:sqlite';
import { ALLOCATIONS, BRIGHTDATA_DATASET_ID, brightDataAcquisitionInterlock, parseBrightDataTimestamp } from './brightdata-quota';
import { khmer24RunSummarySchema, KHMER24_WINDOWS } from '../modules/parser/khmer24-run-summary';
import { initKhmer24RunReceipts, pruneKhmer24Receipts } from '../database/khmer24-run-receipts';
import { RETRY_ELIGIBLE_SOURCE } from '../database/saved-listing-retry-eligibility';

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const SUNDAY_20_CAMBODIA = Date.UTC(1970, 0, 4, 13);
const RETENTION = 90 * DAY;
const CLAIM_TIMEOUT = 120_000;
const MAX_ATTEMPTS = 5;
const MAX_REPORT_LENGTH = 4000;

export function latestWeeklyDeadline(now: number): number {
  return SUNDAY_20_CAMBODIA + Math.floor((now - SUNDAY_20_CAMBODIA) / WEEK) * WEEK;
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}
function facebookGroupKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !['www.facebook.com','facebook.com'].includes(url.hostname)) return null;
    return /^\/groups\/([^/]+)\/?$/.exec(url.pathname)?.[1] ?? null;
  } catch { return null; }
}
function localDate(ms: number): string {
  return new Date(ms + 7 * 3600_000).toISOString().slice(0, 10);
}

export function collectWeeklySources(db: DatabaseSync, deadline: number) {
  const start = deadline - WEEK;
  const rollout = db.prepare('SELECT observation_coverage_ms FROM weekly_source_report_rollout WHERE id=1').get() as
    { observation_coverage_ms: number };
  const receiptsAvailable = hasTable(db, 'khmer24_run_receipts');
  const slots = new Set<string>();
  for (let day = 1; day <= 7; day++) for (const hour of KHMER24_WINDOWS) {
    slots.add(localDate(start + day * DAY) + 'T' + hour);
  }
  const khmer24 = {
    receiptsAvailable, expected: slots.size, received: 0, successful: 0, coalesced: 0,
    unreported: slots.size, collected: 0, collectionErrors: 0, deliveryErrors: 0,
    deliveryFailures: 0, summaryFailures: 0, latestSuccessfulMs: null as number | null,
  };
  if (receiptsAvailable) {
    const history = hasTable(db, 'khmer24_run_receipt_history') ? `UNION ALL
      SELECT run_id,revision,summary_json FROM khmer24_run_receipt_history WHERE run_id BETWEEN ?1 AND ?2 AND received_at_ms <= ?3` : '';
    const rows = db.prepare(`WITH eligible AS (
      SELECT run_id,revision,summary_json FROM khmer24_run_receipts WHERE run_id BETWEEN ?1 AND ?2 AND received_at_ms <= ?3
      ${history}
    ), ranked AS (
      SELECT summary_json,ROW_NUMBER() OVER(PARTITION BY run_id ORDER BY revision DESC) AS position FROM eligible
    ) SELECT summary_json FROM ranked WHERE position=1`)
      .all(localDate(start + DAY) + 'T09:00', localDate(deadline) + 'T18:00', deadline);
    for (const row of rows) {
      const parsed = khmer24RunSummarySchema.safeParse(JSON.parse(String(row.summary_json)));
      if (!parsed.success) throw new Error('Invalid stored Khmer24 run receipt');
      const run = parsed.data;
      if (run.finishedAtMs > deadline) continue;
      const covered = run.windows.filter(window => slots.delete(window)).length;
      if (!covered) continue;
      khmer24.received++;
      khmer24.coalesced += covered - 1;
      khmer24.collected += run.collected;
      khmer24.deliveryFailures += run.deliveryFailures;
      khmer24.summaryFailures += run.summaryFailures;
      if (run.delivery === 'error') khmer24.deliveryErrors++;
      if (run.collection === 'success') {
        khmer24.successful++;
        khmer24.latestSuccessfulMs = Math.max(khmer24.latestSuccessfulMs ?? 0, run.finishedAtMs);
      } else khmer24.collectionErrors++;
    }
    khmer24.unreported = slots.size;
  }
  // All aggregates use the same acceptance cohort and only facts visible by
  // the deadline. A saved retry can resolve an originally unclassified row later.
  const cohort = `WITH eligible_observations AS (
    SELECT id,method,source_registry_id,source_item_id,acquisition_run_key,source_change,accepted_at_ms,
      CASE WHEN resolved_at_ms > ?2 THEN 'UNCLASSIFIED' ELSE classification END AS classification
    FROM source_acquisition_observations WHERE accepted_at_ms > ?1 AND accepted_at_ms <= ?2
  ), eligible_bindings AS (
    SELECT b.* FROM source_acquisition_bindings b JOIN eligible_observations o ON o.id=b.observation_id
    WHERE b.bound_at_ms >= o.accepted_at_ms AND b.bound_at_ms <= ?2
  )`;
  const observations = db.prepare(`${cohort} SELECT method, COUNT(*) AS observations, COUNT(DISTINCT acquisition_run_key) AS runs,
    COUNT(DISTINCT source_item_id) AS items,
    SUM(source_change='new') AS newItems, SUM(source_change='updated') AS updated,
    SUM(classification='HOUSING_SUPPLY') AS supply, SUM(classification='HOUSING_DEMAND') AS demand,
    SUM(classification='HOUSING_ADJACENT') AS adjacent,
    SUM(classification='IRRELEVANT') AS irrelevant, SUM(classification NOT IN ('HOUSING_SUPPLY','HOUSING_DEMAND','HOUSING_ADJACENT','IRRELEVANT')) AS unclassified,
    SUM(EXISTS (SELECT 1 FROM eligible_bindings b WHERE b.observation_id=o.id)) AS boundObservations,
    SUM(classification='HOUSING_DEMAND' AND EXISTS (SELECT 1 FROM eligible_bindings b WHERE b.observation_id=o.id AND b.entity_type='demand')) AS demandBoundObservations,
    SUM(classification='HOUSING_SUPPLY' AND (
        NOT EXISTS (SELECT 1 FROM eligible_bindings b WHERE b.observation_id=o.id AND b.entity_type='listing') OR
        NOT EXISTS (SELECT 1 FROM eligible_bindings b WHERE b.observation_id=o.id AND b.entity_type='property'))) AS missingHousingBindings,
    MAX(accepted_at_ms) AS latestAcceptedMs
    FROM eligible_observations o GROUP BY method`).all({'?1':start,'?2':deadline});
  const bindings = db.prepare(`${cohort} SELECT o.method, b.entity_type AS type, COUNT(DISTINCT b.entity_id) AS distinctCount,
    COUNT(DISTINCT CASE WHEN b.created_in_run=1 THEN b.entity_id END) AS created
    FROM eligible_observations o JOIN eligible_bindings b ON b.observation_id=o.id
    GROUP BY o.method,b.entity_type`).all({'?1':start,'?2':deadline});
  const groups = db.prepare(`${cohort}, obs AS (
      SELECT source_registry_id,COUNT(*) AS observations,COUNT(DISTINCT source_item_id) AS items,
        COUNT(DISTINCT acquisition_run_key) AS runs,
        SUM(classification NOT IN ('HOUSING_SUPPLY','HOUSING_DEMAND','HOUSING_ADJACENT','IRRELEVANT')) AS unclassified,
        SUM(classification='HOUSING_DEMAND') AS demand,
        SUM(EXISTS (SELECT 1 FROM eligible_bindings b WHERE b.observation_id=o.id)) AS boundObservations,
        MAX(accepted_at_ms) AS latestAcceptedMs
      FROM eligible_observations o
      WHERE method='BRIGHTDATA' GROUP BY source_registry_id
    ), entities AS (
      SELECT o.source_registry_id,
        COUNT(DISTINCT CASE WHEN b.entity_type='property' THEN b.entity_id END) AS properties,
        COUNT(DISTINCT CASE WHEN b.entity_type='property' AND b.created_in_run=1 THEN b.entity_id END) AS newProperties,
        COUNT(DISTINCT CASE WHEN b.entity_type='listing' THEN b.entity_id END) AS listings,
        COUNT(DISTINCT CASE WHEN b.entity_type='listing' AND b.created_in_run=1 THEN b.entity_id END) AS newListings,
        COUNT(DISTINCT CASE WHEN b.entity_type='demand' THEN b.entity_id END) AS demandObjects
      FROM eligible_observations o JOIN eligible_bindings b ON b.observation_id=o.id
      WHERE o.method='BRIGHTDATA' GROUP BY o.source_registry_id
    ) SELECT obs.*, r.name,r.url,COALESCE(entities.properties,0) AS properties,
      COALESCE(entities.newProperties,0) AS newProperties,COALESCE(entities.listings,0) AS listings,
      COALESCE(entities.newListings,0) AS newListings,COALESCE(entities.demandObjects,0) AS demandObjects
      FROM obs LEFT JOIN entities USING(source_registry_id) LEFT JOIN source_registry r ON r.id=obs.source_registry_id
      ORDER BY newProperties DESC,obs.source_registry_id`).all({'?1':start,'?2':deadline});
  const acquisitionPairs = db.prepare(`${cohort} SELECT o.acquisition_run_key AS runKey,o.source_registry_id AS registryId,r.url,
      COUNT(DISTINCT o.id) AS observations,
      COUNT(DISTINCT CASE WHEN b.entity_type='property' AND b.created_in_run=1 THEN b.entity_id END) AS newProperties
      FROM eligible_observations o LEFT JOIN source_registry r ON r.id=o.source_registry_id
      LEFT JOIN eligible_bindings b ON b.observation_id=o.id
      WHERE o.method='BRIGHTDATA'
      GROUP BY o.acquisition_run_key,o.source_registry_id`).all({'?1':start,'?2':deadline});
  const combined = db.prepare(`${cohort} SELECT b.entity_type AS type, COUNT(DISTINCT b.entity_id) AS distinctCount,
    COUNT(DISTINCT CASE WHEN b.created_in_run=1 THEN b.entity_id END) AS created
    FROM eligible_observations o JOIN eligible_bindings b ON b.observation_id=o.id
    WHERE o.method IN ('BRIGHTDATA','KHMER24_SCRAPER') GROUP BY b.entity_type`).all({'?1':start,'?2':deadline});
  const overlap = db.prepare(`${cohort} SELECT type, COUNT(*) AS count FROM (
    SELECT b.entity_type AS type,b.entity_id FROM eligible_bindings b
    JOIN eligible_observations o ON o.id=b.observation_id
    GROUP BY b.entity_type,b.entity_id HAVING COUNT(DISTINCT o.method)>1
    ) GROUP BY type`).all({'?1':start,'?2':deadline});
  const lateCreations = db.prepare(`SELECT o.method,b.entity_type AS type,COUNT(DISTINCT b.entity_id) AS created
    FROM source_acquisition_bindings b JOIN source_acquisition_observations o ON o.id=b.observation_id
    WHERE o.accepted_at_ms <= ? AND b.bound_at_ms > ? AND b.bound_at_ms <= ? AND b.created_in_run=1
    GROUP BY o.method,b.entity_type`).all(start,start,deadline);
  const lateResolutions = db.prepare(`SELECT method,classification,COUNT(*) AS count
    FROM source_acquisition_observations
    WHERE accepted_at_ms <= ? AND resolved_at_ms > ? AND resolved_at_ms <= ?
      AND classification <> 'UNCLASSIFIED' AND method IN ('BRIGHTDATA','KHMER24_SCRAPER')
    GROUP BY method,classification ORDER BY method,classification`).all(start,start,deadline);
  const route = (method: string) => {
    const row = observations.find(entry => entry.method === method);
    const entity = (type: string, field: 'distinctCount' | 'created') =>
      Number(bindings.find(b => b.method === method && b.type === type)?.[field] ?? 0);
    return {
      observations: Number(row?.observations ?? 0), runs: Number(row?.runs ?? 0), items: Number(row?.items ?? 0),
      newItems: Number(row?.newItems ?? 0), updated: Number(row?.updated ?? 0),
      supply: Number(row?.supply ?? 0), demand: Number(row?.demand ?? 0), adjacent: Number(row?.adjacent ?? 0), irrelevant: Number(row?.irrelevant ?? 0),
      unclassified: Number(row?.unclassified ?? 0), boundObservations: Number(row?.boundObservations ?? 0),
      missingHousingBindings: Number(row?.missingHousingBindings ?? 0), demandBoundObservations: Number(row?.demandBoundObservations ?? 0),
      latestAcceptedMs: row?.latestAcceptedMs == null ? null : Number(row.latestAcceptedMs), newProperties: entity('property','created'),
      properties: entity('property','distinctCount'), listings: entity('listing','distinctCount'),
      newListings: entity('listing','created'), demandObjects: entity('demand','distinctCount'),
    };
  };
  return { coverageStart: rollout.observation_coverage_ms, brightdata: route('BRIGHTDATA'),
    khmer24: { ...khmer24, ...route('KHMER24_SCRAPER') }, combined, overlap, groups, acquisitionPairs, lateCreations, lateResolutions };
}

/** Read the control ledger without creating it or writing to the provider account. */
export function collectBrightDataLedger(path: string, deadline: number) {
  let control: DatabaseSync | undefined;
  try {
    control = new DatabaseSync(path, { readOnly: true });
    if (!hasTable(control, 'brightdata_quota_requests') || !hasTable(control, 'brightdata_quota_months')) return null;
    const start = new Date(deadline - WEEK).toISOString();
    const end = new Date(deadline).toISOString();
    control.function('strict_timestamp', value => {
      const time = parseBrightDataTimestamp(value);
      return Number.isFinite(time) ? time : null;
    });
    control.exec('PRAGMA busy_timeout=1000; BEGIN');
    // The ledger stores the latest state, not an event history. A row modified after
    // the deadline is conservatively unknown at that deadline, including settlement.
    const requests = control.prepare(`SELECT request_id,month,job_id,run_id,group_url,bucket,cap,
      CASE WHEN strict_timestamp(updated_at) BETWEEN strict_timestamp(created_at) AND strict_timestamp(?) THEN state END AS state,
      CASE WHEN strict_timestamp(updated_at) BETWEEN strict_timestamp(created_at) AND strict_timestamp(?) THEN records_received END AS records,
      CASE WHEN strict_timestamp(updated_at) BETWEEN strict_timestamp(created_at) AND strict_timestamp(?) AND length(trim(reconciliation_ref))>0 THEN billed_credits END AS billed
      FROM brightdata_quota_requests WHERE strict_timestamp(created_at) > strict_timestamp(?) AND strict_timestamp(created_at) <= strict_timestamp(?)`)
      .all(end,end,end,start,end);
    const month = localDate(deadline).slice(0,7);
    const columns = control.prepare('PRAGMA table_info(brightdata_quota_months)').all();
    const mode = columns.some(column=>column.name==='accounting_mode') ? 'accounting_mode' : "'provider'";
    const proof = control.prepare(`SELECT month,provider_cap,provider_used,observed_at,${mode} AS accounting_mode FROM brightdata_quota_months
      WHERE (month=? OR (month<? AND ${mode}='local_counted'))
      AND (((${mode}='provider' AND hard_cap_verified=1 OR ${mode}='local_reserved' AND hard_cap_verified=0)
        AND limit_verified=1 AND free_cap_verified=1 AND billing_period_verified=1)
        OR (${mode}='local_counted' AND hard_cap_verified=0 AND provider_cap=5000))
      AND max_credits_per_record=1 AND provider_cap BETWEEN 1 AND 5000
      AND provider_used>=0 AND strict_timestamp(observed_at)<=strict_timestamp(?)
      AND dataset_id=? AND length(trim(account_ref))>0 AND length(trim(evidence_ref))>0
      ORDER BY month DESC LIMIT 1`).get(month,month,end,BRIGHTDATA_DATASET_ID);
    const local = proof?.accounting_mode === 'local_counted';
    const baseline = proof ? (proof.month === month ? Number(proof.provider_used) : 0) : null;
    const localPolicyMonth = local ? String(proof.month) : null;
    const exposureRows = control.prepare(`SELECT month,bucket,cap,CASE WHEN strict_timestamp(updated_at) BETWEEN strict_timestamp(created_at) AND strict_timestamp(?)
        AND length(trim(reconciliation_ref))>0 THEN billed_credits END AS billed,
      CASE WHEN strict_timestamp(updated_at) BETWEEN strict_timestamp(created_at) AND strict_timestamp(?) THEN records_received END AS records,
      CASE WHEN strict_timestamp(updated_at) BETWEEN strict_timestamp(created_at) AND strict_timestamp(?) THEN 0 ELSE 1 END AS unknown,
      CASE WHEN strict_timestamp(updated_at) BETWEEN strict_timestamp(created_at) AND strict_timestamp(?) THEN state END AS state
      FROM brightdata_quota_requests WHERE month<=? AND (strict_timestamp(created_at)<=strict_timestamp(?) OR strict_timestamp(created_at) IS NULL)`)
      .all(end,end,end,end,month,end);
    const monthlyRows = exposureRows.filter(row=>row.month===month);
    const locallyCounted = (row: typeof exposureRows[number]) => localPolicyMonth !== null && String(row.month) >= localPolicyMonth;
    const carryover = exposureRows.filter(row=>row.month!==month && row.billed==null &&
      !(locallyCounted(row) && ['completed','failed'].includes(String(row.state))));
    const exposure = (row: typeof exposureRows[number]) => locallyCounted(row) && row.state === 'completed' && row.records != null
      ? Number(row.records) : Math.max(Number(row.cap),Number(row.records ?? 0));
    const monthlyReservedCredits = monthlyRows.reduce((sum,row)=>sum+(row.billed==null ? exposure(row) : 0),0);
    const carryoverCredits = carryover.reduce((sum,row)=>sum+exposure(row),0);
    const reservedCredits = monthlyReservedCredits + carryoverCredits;
    const unknownExposureRequests = exposureRows.filter(row=>row.unknown===1).length;
    const unresolvedRequests = carryover.length + monthlyRows.filter(row=>row.billed==null &&
      ['reserved','accepted','ambiguous','over_limit'].includes(String(row.state))).length;
    const incidentBlocked = brightDataAcquisitionInterlock(control, month, deadline).blocked;
    const acquisitionBlocked = incidentBlocked ? true : unknownExposureRequests ? null : false;
    const observedAt = proof ? parseBrightDataTimestamp(proof.observed_at) : NaN;
    const age = deadline-observedAt;
    const fresh = proof && Number.isFinite(age) && age>=0 && (local || ((proof.accounting_mode==='local_reserved' || age<=DAY) &&
      localDate(observedAt).slice(0,7) === month));
    const accountedRequests = requests.map(row => ({ request_id: row.request_id, month: row.month, job_id: row.job_id,
      run_id: row.run_id, group_url: row.group_url, bucket: row.bucket, cap: row.cap,
      state: row.state, records: row.records, billed: row.billed,
      localCredits: localPolicyMonth !== null && String(row.month) >= localPolicyMonth && row.state === 'completed' && row.records != null
        ? Number(row.records) : null }));
    const known = requests.filter(row => row.billed != null);
    const accounted = accountedRequests.filter(row => row.billed != null || row.localCredits != null);
    const records = requests.filter(row => row.records != null);
    const buckets = Object.keys(ALLOCATIONS).map(bucket=>({bucket,committed:monthlyRows.filter(row=>row.bucket===bucket)
      .reduce((sum,row)=>sum+(row.billed==null ? exposure(row) : Number(row.billed)),0)}));
    const schedule = hasTable(control,'brightdata_schedule_windows') ? control.prepare(`SELECT status, COUNT(*) AS n
      FROM brightdata_schedule_windows WHERE strict_timestamp(window_key)>strict_timestamp(?) AND strict_timestamp(window_key)<=strict_timestamp(?)
      AND strict_timestamp(updated_at)<=strict_timestamp(?) GROUP BY status`).all(start,end,end) : null;
    const jobRows = hasTable(control, 'brightdata_jobs') ? control.prepare(`SELECT
      CASE WHEN strict_timestamp(j.updated_at) BETWEEN strict_timestamp(j.created_at) AND strict_timestamp(?) THEN j.status END AS status, j.group_count,
      (SELECT COUNT(*) FROM brightdata_quota_requests r WHERE r.job_id=j.id
        AND strict_timestamp(r.created_at)<=strict_timestamp(?) AND strict_timestamp(r.updated_at) BETWEEN strict_timestamp(r.created_at) AND strict_timestamp(?) AND r.state='completed') AS completed_groups
      FROM brightdata_jobs j WHERE strict_timestamp(j.created_at)>strict_timestamp(?) AND strict_timestamp(j.created_at)<=strict_timestamp(?)`).all(end,end,end,start,end) : null;
    const jobStates = jobRows ? {
      total: jobRows.length,
      completed: jobRows.filter(row => row.status === 'completed').length,
      failed: jobRows.filter(row => row.status === 'failed').length,
      needsReview: jobRows.filter(row => row.status === 'needs_review').length,
      cancelled: jobRows.filter(row => row.status === 'cancelled').length,
      active: jobRows.filter(row => ['queued','collecting','classifying'].includes(String(row.status))).length,
      unknown: jobRows.filter(row => row.status == null).length,
      partial: jobRows.filter(row => ['failed','needs_review','cancelled'].includes(String(row.status)) &&
        Number(row.completed_groups) > 0 && Number(row.completed_groups) < Number(row.group_count)).length,
    } : null;
    return { requests: requests.length, jobs: new Set(requests.map(row=>row.job_id)).size,
      completed: requests.filter(row=>row.state==='completed').length,
      failed: requests.filter(row=>row.state==='failed'||row.state==='over_limit').length,
      unknownRequests: requests.filter(row => row.state == null).length,
      openRequests: requests.filter(row => ['reserved','accepted','ambiguous'].includes(String(row.state))).length,
      jobStates,
      records: records.length ? records.reduce((sum,row)=>sum+Number(row.records),0) : null,
      billed: known.length ? known.reduce((sum,row)=>sum+Number(row.billed),0) : null,
      unsettled: requests.length-known.length,
      localCredits: local ? accountedRequests.reduce((sum,row)=>sum+(row.localCredits ?? 0),0) : null,
      accountedCredits: accounted.length ? accounted.reduce((sum,row)=>sum+Number(row.billed ?? row.localCredits),0) : null,
      unaccountedRequests: requests.length-accounted.length, accountingMode: proof?.accounting_mode ?? null, reservedCredits,
      monthlyReservedCredits, carryoverCredits, carryoverRequests: carryover.length,
      unknownExposureRequests, unresolvedRequests, acquisitionBlocked,
      providerUsed: local ? null : baseline, localBaseline: local ? baseline : null, providerCap: proof ? Number(proof.provider_cap) : null,
      remaining: fresh && !unknownExposureRequests ?
        Math.max(0,Number(proof.provider_cap)-Number(baseline)-reservedCredits) : null,
      proofAt: proof ? String(proof.observed_at) : null, requestRows: accountedRequests, buckets, schedule };
  } catch {
    return null;
  } finally { control?.close(); }
}

export function buildWeeklySourceReport(db: DatabaseSync, deadline: number, ledgerPath: string): string {
  const s = collectWeeklySources(db, deadline);
  const ledger = collectBrightDataLedger(ledgerPath, deadline);
  const b = s.brightdata;
  const k = s.khmer24;
  const value = (type: string, field: 'distinctCount' | 'created') =>
    Number(s.combined.find(row => row.type === type)?.[field] ?? 0);
  const overlap = (type: string) => Number(s.overlap.find(row => row.type === type)?.count ?? 0);
  const full = s.coverageStart <= deadline - WEEK;
  // Correlate the exact raw acquisition key and Facebook group identity. A
  // registry link may include sorting parameters or a trailing slash.
  const groupKey = (url: unknown) => facebookGroupKey(url);
  const matches = (row: { run_id?: unknown; group_url?: unknown }) => {
    const key = groupKey(row.group_url);
    return key === null ? [] : s.acquisitionPairs.filter(pair =>
      pair.runKey === row.run_id && groupKey(pair.url) === key);
  };
  const requests = ledger?.requestRows ?? [];
  const correlated = requests.filter(row => matches(row).length === 1);
  const usage = !!ledger && ledger.accountedCredits != null && ledger.unaccountedRequests === 0 &&
    requests.every(row => row.state === 'completed' && row.records != null &&
      (Number(row.records) === 0 ? matches(row).length === 0 : matches(row).length === 1 && Number(matches(row)[0].observations) === Number(row.records))) &&
    s.acquisitionPairs.every(pair => requests.filter(row=>matches(row).length===1 && matches(row)[0]===pair).length===1) &&
    b.unclassified===0 && b.missingHousingBindings===0;
  const registries = db.prepare("SELECT id,name,url FROM source_registry WHERE source_type='FACEBOOK_GROUP'").all();
  const providerGroups = new Set(requests.map(row=>groupKey(row.group_url)).filter(key=>key!==null));
  const groups = [...s.groups];
  for (const key of providerGroups) {
    if (groups.some(group=>groupKey(group.url)===key)) continue;
    const registry = registries.filter(row=>groupKey(row.url)===key);
    groups.push({ source_registry_id: registry.length===1 ? registry[0].id : null,
      name: registry.length===1 ? registry[0].name : key, url: `https://www.facebook.com/groups/${key}`,
      observations:0, items:0, runs:0, newProperties:0, newListings:0, boundObservations:0, unclassified:0, demand:0 });
  }
  const groupStats = groups.map(group => {
    const key = groupKey(group.url);
    // Ambiguous aliases cannot receive the same provider cost twice.
    const unique = key!==null && groups.filter(candidate=>groupKey(candidate.url)===key).length===1;
    const rows = unique ? requests.filter(row=>groupKey(row.group_url)===key) : [];
    const settled = rows.filter(row=>row.billed!=null || row.localCredits!=null);
    const knownCredits = settled.reduce((sum,row)=>sum+Number(row.billed ?? row.localCredits),0);
    const matched = rows.filter(row=>matches(row).length===1 && matches(row)[0].registryId===group.source_registry_id);
    const records = rows.filter(row=>row.records!=null);
    return { group, rows, settled, knownCredits, matched, rawRows: records.length ? records.reduce((sum,row)=>sum+Number(row.records),0) : null };
  });
  const eligible = groupStats.filter(g=>Number(g.group.demand)===0 && g.rows.length>0 && g.rows.every(row=>row.bucket!=='reserve') && g.knownCredits>0);
  const ranked = [...eligible].sort((a,b)=>Number(b.group.newProperties)/b.knownCredits-Number(a.group.newProperties)/a.knownCredits);
  const best = ranked[0];
  const worst = ranked.at(-1);
  const weekStart = localDate(deadline-WEEK);
  const regularWeek = weekStart.slice(0,7) === localDate(deadline).slice(0,7) && Number(weekStart.slice(8,10)) > 7;
  const recommendation = regularWeek && usage && full && ledger?.unresolvedRequests===0 && ledger.acquisitionBlocked===false && ledger.remaining!=null && ledger.remaining>0 && b.demand===b.demandBoundObservations && best && worst && best!==worst &&
    Number(best.group.newProperties)/best.knownCredits > Number(worst.group.newProperties)/worst.knownCredits
    ? `Рекомендация: проверить перенос части бюджета из ${String(worst.group.name).slice(0,50)} в ${String(best.group.name).slice(0,50)} с учётом спроса и покрытия; требуется решение владельца.`
    : 'Рекомендация: сохранить распределение до подтверждения затрат, покрытия спроса и сопоставления запросов с результатами.';
  const monthDays = new Date(Date.UTC(Number(localDate(deadline).slice(0,4)),Number(localDate(deadline).slice(5,7)),0)).getUTCDate();
  const daysLeft = monthDays-Number(localDate(deadline).slice(8,10));
  const forecast = regularWeek && usage && full && ledger?.unresolvedRequests===0 && ledger.acquisitionBlocked===false && ledger.remaining!=null && ledger.accountedCredits!=null
    ? `Прогноз при недельном темпе: ещё ${(ledger.accountedCredits/7*daysLeft).toFixed(0)} кредитов до конца месяца при неизменном темпе.`
    : 'Прогноз расхода: недостаточно подтверждённых данных.';
  const previous = collectWeeklySources(db, deadline - WEEK);
  const comparable = s.coverageStart <= deadline - 2 * WEEK && [b,previous.brightdata].every(route =>
    route.observations > 0 && route.unclassified===0 && route.missingHousingBindings===0);
  const delta = comparable ? (100 * b.newProperties / b.observations - 100 * previous.brightdata.newProperties / previous.brightdata.observations).toFixed(1) : null;
  const date = localDate(deadline);
  const name = (value: unknown) => String(value ?? 'Неизвестная группа').replace(/\s+/g,' ').slice(0,48);
  const freshness = (ms: number|null) => ms === null ? 'нет данных' : new Date(ms+7*3600000).toISOString().slice(0,16).replace('T',' ')+' ICT';
  const demandLine = (route: typeof b) => {
    const prefix = `Спрос: принятых наблюдений ${route.demand}; `;
    if (!route.demandBoundObservations) return prefix + 'канонический учёт недоступен';
    return prefix + `канонических объектов со связью ${route.demandObjects} (${route.demandBoundObservations < route.demand ? 'покрытие частичное' : 'все принятые наблюдения связаны'})`;
  };
  const groupLines = groupStats.slice(0,10).map(({group:g,rows,settled,knownCredits,matched,rawRows}) => `${name(g.name)}: ${g.observations}/${g.items}/${g.newProperties}/${g.newListings}/${g.boundObservations}/${g.unclassified}/${g.demand}; ${rawRows ?? 'н/д'}; ${settled.length ? knownCredits : 'н/д'} (${settled.length}/${rows.length}, связь ${matched.length})`);
  const sections = [
    'Homeasy — отчёт за неделю до ' + date + ', 20:00 ICT',
    full ? 'Учёт атрибуции действует весь период.' : 'Покрытие атрибуции неполное. Числа ниже относятся только к зафиксированным событиям.',
    'Срез по времени приёма; поздние обновления и сверки могут отсутствовать. Состояние старых запусков полностью не восстанавливается.',
    '',
    'Facebook / Bright Data',
    ledger ? `Задания с запросами: ${ledger.jobs}; запросы: ${ledger.requests}; завершено: ${ledger.completed}; ошибок: ${ledger.failed}; открыто: ${ledger.openRequests}; состояние на срез неизвестно: ${ledger.unknownRequests}; строк провайдера (известно): ${ledger.records ?? 'нет данных'}.` : 'Журнал провайдера недоступен.',
    ledger?.jobStates ? `Задания по журналу: ${ledger.jobStates.total}; завершено: ${ledger.jobStates.completed}; ошибки: ${ledger.jobStates.failed}; требуют проверки: ${ledger.jobStates.needsReview}; отменено: ${ledger.jobStates.cancelled}; активны: ${ledger.jobStates.active}; частичный сбор: ${ledger.jobStates.partial}; состояние на срез неизвестно: ${ledger.jobStates.unknown}.` : 'Полный журнал заданий недоступен.',
    ledger?.accountingMode==='local_counted'
      ? `Локально учтённые кредиты за неделю: ${ledger.localCredits}; запросов без окончательного учёта: ${ledger.unaccountedRequests}.`
      : `Подтверждённые кредиты (известная часть): ${ledger?.billed ?? 'нет данных'}; незакрытых запросов: ${ledger?.unsettled ?? 'нет данных'}.`,
    ledger?.accountingMode==='local_counted'
      ? `Локальный остаток: ${ledger.remaining ?? 'нет данных'}/${ledger.providerCap}; начальный расход: ${ledger.localBaseline}; учёт полученных строк, включая повторы.`
      : ledger?.accountingMode==='local_reserved'
      ? `Локальный расчётный остаток: ${ledger.remaining ?? 'нет данных'}; наблюдение: ${ledger.proofAt ?? 'нет данных'}. Жёсткий лимит провайдера не подтверждён.`
      : `Расчётный остаток с учётом резервов: ${ledger?.remaining ?? 'нет данных'}; подтверждение: ${ledger?.proofAt ?? 'нет данных'}.`,
    ledger?.unknownExposureRequests
      ? `По заявленным лимитам резерв: ${ledger.reservedCredits}; состояние резерва на срез неизвестно (${ledger.unknownExposureRequests} зап.).`
      : `${ledger?.accountingMode==='local_counted' ? 'Учтённые строки и резерв за месяц' : 'Резерв незакрытых запросов за месяц'}: ${ledger?.monthlyReservedCredits ?? 'нет данных'}.${ledger?.carryoverRequests ? ` Резерв прошлых месяцев: ${ledger.carryoverCredits} (${ledger.carryoverRequests} зап.).` : ''}`,
    ...(ledger?.acquisitionBlocked ? ['Новые запросы заблокированы: требуется новое подтверждение лимитов.'] : []),
    ...(ledger?.unresolvedRequests ? [`Незакрытых финансовых блокировок: ${ledger.unresolvedRequests}; новые запросы заблокированы до ${ledger.accountingMode==='local_counted' ? 'восстановления или разбора результата' : 'сверки'}.`] : []),
    ...(ledger?.providerUsed!=null ? [`Наблюдение расхода провайдера: ${ledger.providerUsed}/${ledger.providerCap}${ledger.providerUsed>Number(ledger.providerCap) ? ' (лимит превышен)' : ''}.`] : []),
    ...(ledger ? [`Месячное распределение (${ledger.unknownExposureRequests ? 'условный расчёт по заявленным лимитам' : 'известные расходы и резервы'}): ${Object.entries(ALLOCATIONS).map(([bucket,cap])=>`${bucket} ${Number(ledger.buckets.find(row=>row.bucket===bucket)?.committed ?? 0)}/${cap}`).join(', ')}.`] : []),
    `Принятые наблюдения: ${b.observations}; запусков: ${b.runs}; источниковых записей: ${b.items}; повторов: ${b.observations-b.items}; со связями: ${b.boundObservations}; без классификации: ${b.unclassified}.`,
    `Канонические объекты: ${b.properties} (новых ${b.newProperties}); объявления: ${b.listings} (новых ${b.newListings}); без полных связей предложений: ${b.missingHousingBindings}. Последний приём: ${freshness(b.latestAcceptedMs)}.`,
    demandLine(b),
    ledger ? `Запросы со связью по запуску и группе: ${correlated.length}/${requests.length}.` : 'Связь запросов с наблюдениями: нет данных.',
    usage && full && ledger.accountedCredits! > 0 ? `Объектов на 100 кредитов (оценка по недельным итогам): ${(100*b.newProperties/ledger.accountedCredits!).toFixed(1)}.` : 'Объектов на 100 кредитов: недостаточно подтверждённых данных.',
    `Группы: принятые / уник. записи / новые объекты / новые объявления / связи / без классиф. / спрос; строки провайдера; известные кредиты (${ledger?.accountingMode==='local_counted' ? 'локально учтено запросов' : 'сверено запросов'}):`,
    ...(ledger?.schedule ? [`Окна с известным состоянием: ${ledger.schedule.map(row=>`${row.status} ${row.n}`).join(', ') || 'нет данных'}.`] : []),
    forecast, recommendation,
    '',
    'Khmer24',
    k.receiptsAvailable ? `Окон: ${k.expected}; запусков с отчётом: ${k.received}; успешных: ${k.successful}; объединено окон: ${k.coalesced}; без отчёта: ${k.unreported}.` : 'Журнал запусков недоступен.',
    `Получено: ${k.receiptsAvailable && k.received ? k.collected : 'нет данных'}; ошибок сбора: ${k.receiptsAvailable && k.received ? k.collectionErrors : 'нет данных'}; ошибок доставки: ${k.receiptsAvailable && k.received ? k.deliveryFailures : 'нет данных'}.`,
    `Принятые наблюдения: ${k.observations}; запусков: ${k.runs}; источниковых записей: ${k.items}; повторов: ${k.observations-k.items}; со связями: ${k.boundObservations}; без классификации: ${k.unclassified}.`,
    `Канонические объекты: ${k.properties} (новых ${k.newProperties}); объявления: ${k.listings} (новых ${k.newListings}); без полных связей предложений: ${k.missingHousingBindings}; обновлений источника: ${k.updated}.`,
    demandLine(k),
    `Запусков с ошибкой доставки: ${k.receiptsAvailable && k.received ? k.deliveryErrors : 'нет данных'}; ошибок отправки сводок: ${k.receiptsAvailable && k.received ? k.summaryFailures : 'нет данных'}.`,
    `Последний успешный сбор за неделю: ${k.latestSuccessfulMs === null ? 'нет данных' : new Date(k.latestSuccessfulMs + 7*3600_000).toISOString().slice(0,16).replace('T',' ') + ' ICT'}.`,
    '',
    'Общее (зафиксированные наблюдения)',
    `Уникальные объекты: ${value('property','distinctCount')}; объявления: ${value('listing','distinctCount')}; новые объекты: ${value('property','created')}.`,
    ...(s.lateCreations.length ? [`Создано за неделю из ранее принятых наблюдений: ${s.lateCreations.filter(row=>row.type==='property').reduce((sum,row)=>sum+Number(row.created),0)} объектов / ${s.lateCreations.filter(row=>row.type==='listing').reduce((sum,row)=>sum+Number(row.created),0)} объявлений.`] : []),
    ...(s.lateResolutions.length ? [`Классифицировано за неделю из ранее принятых наблюдений: ${s.lateResolutions.map(row=>`${row.method === 'BRIGHTDATA' ? 'Bright Data' : 'Khmer24'} ${row.classification} ${row.count}`).join(', ')}.`] : []),
    `Пересечение источников: ${overlap('property')} объектов / ${overlap('listing')} объявлений; повторные принятые наблюдения: ${b.observations-b.items+k.observations-k.items}.`,
    `Предложения: ${b.supply+k.supply}; спрос: ${b.demand+k.demand}; смежные: ${b.adjacent+k.adjacent}; нерелевантные: ${b.irrelevant+k.irrelevant}; без классификации: ${b.unclassified+k.unclassified}.`,
    `Изменение выхода Bright Data на 100 принятых наблюдений: ${delta === null ? 'недостаточно сопоставимых данных' : delta + ' объекта'}.`,
  ];
  const groupIndex = sections.findIndex(line => line.startsWith('Группы:')) + 1;
  // Preserve the complete source and combined summaries; trim only optional group rows.
  for (let count=groupLines.length; count>=0; count--) {
    const omitted = groupStats.length-count;
    const details = [...groupLines.slice(0,count), ...(omitted ? [`Ещё групп: ${omitted}; включены в общие итоги.`] : [])];
    const report = [...sections.slice(0,groupIndex),...details,...sections.slice(groupIndex)].join('\n');
    if (report.length <= MAX_REPORT_LENGTH) return report;
  }
  throw new Error('Weekly source report summary exceeds Telegram limit');
}

export type WeeklySendResult = { status: 'sent' | 'failed' } | { status: 'retry'; retryAfterMs: number };
export class WeeklySourceReportService {
  private timer: NodeJS.Timeout | null = null;
  private active: Promise<void> | null = null;
  private readonly recipients: number[];
  constructor(private readonly db: DatabaseSync, adminIds: number[],
    private readonly send: (recipient: number, body: string) => Promise<WeeklySendResult>,
    private readonly reportBuilder: (deadline: number) => string) {
    this.recipients = [...new Set(adminIds.filter(id => Number.isSafeInteger(id) && id > 0))];
  }

  start(): void {
    if (this.timer) return;
    if (!this.recipients.length) console.warn('[WeeklySourceReport] No valid recipients');
    this.db.prepare('UPDATE weekly_source_report_rollout SET activated_at_ms=COALESCE(activated_at_ms,?) WHERE id=1').run(Date.now());
    const tick = () => void this.tick().catch(() => console.error('[WeeklySourceReport] Tick failed'));
    this.timer = setInterval(tick,60_000);
    this.timer.unref();
    tick();
  }
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.active;
  }
  tick(now = Date.now()): Promise<void> {
    if (this.active) return this.active;
    this.active = this.process(now).finally(() => { this.active = null; });
    return this.active;
  }
  private materialize(now: number): void {
    const deadline = latestWeeklyDeadline(now);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("UPDATE weekly_source_report_deliveries SET status='uncertain',updated_at_ms=? WHERE status='sending' AND updated_at_ms<=?")
        .run(now, now-CLAIM_TIMEOUT);
      this.db.prepare('DELETE FROM weekly_source_report_deliveries WHERE deadline_ms<?').run(now-RETENTION);
      this.db.prepare('DELETE FROM weekly_source_reports WHERE deadline_ms<?').run(now-RETENTION);
      const expiredObservations = `SELECT o.id FROM source_acquisition_observations o
        WHERE COALESCE(o.accepted_at_ms,o.observed_at_ms) < ?1
        AND (o.resolved_at_ms IS NULL OR o.resolved_at_ms < ?1)
        AND NOT (o.classification='UNCLASSIFIED' AND EXISTS (
          SELECT 1 FROM source_items s LEFT JOIN saved_listing_retries r ON r.source_item_id=s.id
            AND r.content_hash IS s.content_hash AND r.media_hash IS s.media_hash
            AND r.input_revision=s.retry_input_revision
          WHERE s.id=o.source_item_id AND s.retry_input_revision=COALESCE(o.resolved_input_revision,o.input_revision)
            AND (${RETRY_ELIGIBLE_SOURCE}) AND (r.source_item_id IS NULL OR r.terminal=0)
        ))
        AND NOT EXISTS (SELECT 1 FROM source_acquisition_bindings b WHERE b.observation_id=o.id AND b.bound_at_ms >= ?1)`;
      this.db.prepare(`DELETE FROM source_acquisition_bindings WHERE observation_id IN (${expiredObservations})`).run({'?1':now-RETENTION});
      // Retired recipients must not receive an old report even if later re-added.
      const pending = this.db.prepare("SELECT DISTINCT recipient FROM weekly_source_report_deliveries WHERE status='pending'").all();
      for (const row of pending) if (!this.recipients.includes(Number(row.recipient))) {
        this.db.prepare("UPDATE weekly_source_report_deliveries SET status='failed',updated_at_ms=? WHERE recipient=? AND status='pending'").run(now,row.recipient);
      }
      this.db.prepare(`DELETE FROM source_acquisition_observations WHERE id IN (${expiredObservations})`).run({'?1':now-RETENTION});
      if (hasTable(this.db,'khmer24_run_receipts') && hasTable(this.db,'khmer24_batch_receipts')) {
        // The bot may start before the API has initialized the receipt history.
        if (!hasTable(this.db,'khmer24_run_receipt_history')) initKhmer24RunReceipts(this.db);
        pruneKhmer24Receipts(this.db, now);
      }
      this.db.prepare('UPDATE weekly_source_report_rollout SET observation_coverage_ms=MAX(observation_coverage_ms,?) WHERE id=1').run(now-RETENTION);
      const activation = this.db.prepare('SELECT activated_at_ms FROM weekly_source_report_rollout WHERE id=1').get()?.activated_at_ms;
      if (activation != null && Number(activation) <= deadline && this.recipients.length &&
          !this.db.prepare('SELECT 1 FROM weekly_source_reports WHERE deadline_ms=?').get(deadline)) {
        const body = this.reportBuilder(deadline);
        if (!body || body.length > MAX_REPORT_LENGTH) throw new Error('Invalid report length');
        this.db.prepare('INSERT INTO weekly_source_reports VALUES(?,?,?)').run(deadline,body,now);
        const insert = this.db.prepare("INSERT INTO weekly_source_report_deliveries VALUES(?,?,'pending',0,?,?)");
        for (const recipient of this.recipients) insert.run(deadline,recipient,now,now);
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private async process(now: number): Promise<void> {
    this.materialize(now);
    if (!this.recipients.length) return;
    // Configured recipients only; removed administrators must not receive queued reports.
    const candidates = this.db.prepare(`SELECT d.deadline_ms,d.recipient,r.body FROM weekly_source_report_deliveries d
      JOIN weekly_source_reports r ON r.deadline_ms=d.deadline_ms
      WHERE d.status='pending' AND d.next_attempt_ms<=? ORDER BY d.deadline_ms,d.recipient`).all(now);
    for (const candidate of candidates) {
      const recipient = Number(candidate.recipient);
      if (!this.recipients.includes(recipient)) continue;
      const deadline = Number(candidate.deadline_ms);
      const claim = this.db.prepare(`UPDATE weekly_source_report_deliveries SET status='sending',attempts=attempts+1,updated_at_ms=?
        WHERE deadline_ms=? AND recipient=? AND status='pending' AND next_attempt_ms<=? RETURNING attempts`).get(now,deadline,recipient,now);
      if (!claim) continue;
      let outcome: WeeklySendResult | { status:'uncertain' };
      let timeout: NodeJS.Timeout | undefined;
      try {
        outcome = await Promise.race([this.send(recipient,String(candidate.body)),
          new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Send timeout')),30_000); })]);
      } catch { outcome = { status:'uncertain' }; }
      finally { if (timeout) clearTimeout(timeout); }
      const attempts = Number(claim.attempts);
      const validRetry = outcome.status === 'retry' && Number.isFinite(outcome.retryAfterMs) && outcome.retryAfterMs >= 0;
      const status = outcome.status === 'retry' ? (validRetry && attempts < MAX_ATTEMPTS ? 'pending' : 'failed') : outcome.status;
      const retry = outcome.status === 'retry' && validRetry ? Math.min(DAY,Math.max(1000,outcome.retryAfterMs)) : 0;
      this.db.prepare(`UPDATE weekly_source_report_deliveries SET status=?,next_attempt_ms=?,updated_at_ms=?
        WHERE deadline_ms=? AND recipient=? AND status='sending' AND attempts=?`)
        .run(status,now+retry,now,deadline,recipient,attempts);
      if (status === 'uncertain' || status === 'failed') console.warn('[WeeklySourceReport] Delivery ' + status);
    }
  }
}
