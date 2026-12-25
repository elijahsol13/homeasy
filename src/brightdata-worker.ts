/** VPS-only worker: consumes confirmed admin jobs, calls the existing TS scripts in a separate process. */
import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { BrightDataJobStore, type BrightDataJob } from './services/brightdata-job-control';
import { resolveBrightDataAcquisition, type BrightDataRawEnvelope } from './services/brightdata-acquisition';
import { runBrightDataMediaCycle } from './modules/media/brightdata-hosted-media';
import { brightDataNotificationRecipient } from './services/brightdata-notifications';
import { summarizeIngestionErrors, type IngestionItemError } from './modules/parser/ingestion-failure';

const outputDir = path.resolve(process.env.BRIGHTDATA_OUTPUT_DIR ?? './data/brightdata/raw');

function runScript(script: 'brightdata-batch-test' | 'brightdata-classify', args: string[], vars: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve('dist-tools', 'scripts', `${script}.js`), ...args], {
      cwd: process.cwd(), env: { ...process.env, ...vars }, stdio: 'inherit', shell: false,
    });
    child.once('error', reject);
    child.once('close', (code, signal) => code === 0 ? resolve() : reject(new Error(`${script} exited (${signal ?? code})`)));
  });
}

export async function sendNotification(job: BrightDataJob, message: string): Promise<void> {
  if (!process.env.BOT_TOKEN) return;
  const recipient = brightDataNotificationRecipient(job.chatId, process.env.WEEKLY_SOURCE_REPORT_RECIPIENT_ID);
  if (!recipient) { console.warn('Bright Data notification recipient is not configured'); return; }
  try {
    const response = await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: recipient, text: message }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) console.warn('Bright Data notification failed:', response.status);
  } catch (error) { console.warn('Bright Data notification error:', error); }
}

interface CollectionSummary {
  totalGroups: number;
  groupsAttempted: number;
  recordsReceived: number;
  stopReason: string | null;
  results: Array<{ name: string; url: string; status: string; recordsReceived: number; recordsReturned: number; httpStatus: number }>;
}

export function buildCollectionArgs(job: BrightDataJob): string[] {
  if (job.classificationAttempts > 0 || job.status === 'classifying') throw new Error('Classification job cannot submit collection requests');
  return [
    '--full',
    ...(job.groupIds.length ? [`--group-ids=${job.groupIds.join(',')}`] : []),
    '--submit',
    ...(job.resumeExisting ? ['--resume-existing'] : []),
  ];
}

function validateCollection(job: BrightDataJob, summary: CollectionSummary): void {
  if (summary.totalGroups !== job.groupCount || summary.groupsAttempted !== job.groupCount || summary.results.length !== job.groupCount) {
    throw new Error('Incomplete Bright Data response set; preserve raw data for manual review');
  }
  if (summary.stopReason || summary.results.some((row) => !['success', 'no_records'].includes(row.status))) {
    throw new Error(`Provider collection incomplete: ${summary.stopReason ?? 'one or more groups failed'}`);
  }
  if (!Number.isInteger(summary.recordsReceived) || summary.recordsReceived < 0 || summary.recordsReceived > job.budget) {
    throw new Error('Provider exceeded requested record budget; inspect raw before continuing');
  }
}

async function validateAcquisition(job: BrightDataJob, store: BrightDataJobStore, directory: string, summary: CollectionSummary): Promise<string> {
  const proof = resolveBrightDataAcquisition({ controlDb: store.dbPath, jobId: job.id, sourceRunId: job.runId });
  if (!proof.context.acquisition || job.result?.recordsReceived !== summary.recordsReceived) {
    throw new Error('Missing or inconsistent Bright Data acquisition proof');
  }
  const names = (await fs.readdir(directory)).filter(name => name.startsWith(`${job.runId}_`) && name.endsWith('_raw.json')).sort();
  const hash = createHash('sha256');
  const envelopes: BrightDataRawEnvelope[] = [];
  for (const name of names) {
    const bytes = await fs.readFile(path.join(directory, name));
    hash.update(JSON.stringify([name, createHash('sha256').update(bytes).digest('hex')]));
    envelopes.push(JSON.parse(bytes.toString('utf8')) as BrightDataRawEnvelope);
  }
  proof.validateRaw(envelopes);
  const groups = new Map(envelopes.map(raw => [raw.request?.input?.[0]?.url, raw]));
  for (const row of summary.results) {
    const envelope = groups.get(row.url);
    const records = envelope?.records ?? envelope?.response;
    if (!Array.isArray(records) || row.httpStatus !== envelope?.status || row.recordsReceived !== records.length || row.recordsReturned !== records.length ||
        row.status !== (records.length ? 'success' : 'no_records')) {
      throw new Error('Bright Data summary does not match the completed raw cohort');
    }
    groups.delete(row.url);
  }
  if (groups.size || (job.groupIds.length && envelopes.some(raw => !job.groupIds.includes(raw.request?.input?.[0]?.url?.split('/').pop() ?? '')))) {
    throw new Error('Bright Data raw groups differ from the original collection plan');
  }
  const digest = hash.digest('hex');
  if (job.result?.rawDigest !== undefined && job.result.rawDigest !== digest) {
    throw new Error('Bright Data raw cohort changed since validation');
  }
  return digest;
}

async function reportVersion(filename: string): Promise<string | null> {
  try {
    const stat = await fs.stat(filename, { bigint: true });
    return `${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function validateReport(report: Record<string, unknown>, runId: string, recordsReceived: number): void {
  const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  const counts = report.classificationCounts as Record<string, unknown> | undefined;
  const supply = report.supplyStats as Record<string, unknown> | undefined;
  const demand = report.demandStats as Record<string, unknown> | undefined;
  const categories = ['HOUSING_SUPPLY', 'HOUSING_DEMAND', 'HOUSING_ADJACENT', 'IRRELEVANT', 'UNCLASSIFIED'];
  if (report.runId !== runId || !count(report.totalRaw) || report.totalRaw > recordsReceived ||
      !count(report.totalUniqueSupply) || !count(report.totalUniqueDemand) || !Array.isArray(report.reports) ||
      !counts || !categories.every(key => count(counts[key])) || counts.UNCLASSIFIED !== 0 ||
      categories.reduce((total, key) => total + Number(counts[key]), 0) !== report.totalRaw ||
      report.totalUniqueSupply > Number(counts.HOUSING_SUPPLY) ||
      report.totalUniqueDemand > Number(counts.HOUSING_DEMAND) ||
      !supply || supply.supplyPosts !== counts.HOUSING_SUPPLY || !count(supply.repostClusters) ||
      supply.repostClusters > Number(counts.HOUSING_SUPPLY) ||
      supply.repostClusters < report.totalUniqueSupply ||
      (Number(counts.HOUSING_SUPPLY) > 0 && supply.repostClusters === 0) ||
      supply.extractedClusters !== supply.repostClusters || !demand || demand.demandPosts !== counts.HOUSING_DEMAND ||
      demand.extracted !== demand.demandPosts) {
    throw new Error('Incomplete or invalid Bright Data classification report');
  }
  const groupCategories = ['housingSupply', 'housingDemand', 'housingAdjacent', 'irrelevant', 'unclassified'];
  const totals = [0, 0, 0, 0, 0];
  const names = new Set<string>();
  let uniqueSupply = 0;
  let uniqueDemand = 0;
  for (const group of report.reports) {
    if (!group || typeof group !== 'object' ||
        typeof group.groupName !== 'string' || !group.groupName || names.has(group.groupName) ||
        !count(group.rawPosts) || group.rawPosts === 0 ||
        !groupCategories.every(key => count(group[key])) ||
        groupCategories.reduce((sum, key) => sum + group[key], 0) !== group.rawPosts ||
        !count(group.uniqueSupply) || !count(group.uniqueDemand) ||
        group.uniqueSupply > group.housingSupply || group.uniqueDemand > group.housingDemand ||
        group.firstSeenSupply !== group.uniqueSupply || group.firstSeenDemand !== group.uniqueDemand ||
        group.duplicateSupplyCount !== group.housingSupply - group.uniqueSupply ||
        group.duplicateDemandCount !== group.housingDemand - group.uniqueDemand ||
        !count(group.outOfAreaSupply) || group.outOfAreaSupply > group.housingSupply) {
      throw new Error('Invalid Bright Data group classification report');
    }
    names.add(group.groupName);
    groupCategories.forEach((key, index) => { totals[index] += group[key]; });
    uniqueSupply += group.uniqueSupply;
    uniqueDemand += group.uniqueDemand;
  }
  if (categories.some((key, index) => totals[index] !== counts[key]) ||
      uniqueSupply !== report.totalUniqueSupply || uniqueDemand !== report.totalUniqueDemand) {
    throw new Error('Bright Data group classification totals do not reconcile');
  }
}

interface WorkerDependencies {
  directory: string;
  run: typeof runScript;
  notify: typeof sendNotification;
}

export async function executeJob(job: BrightDataJob, store: BrightDataJobStore, deps: WorkerDependencies = {
  directory: outputDir, run: runScript, notify: sendNotification,
}): Promise<void> {
  const { directory, run, notify } = deps;
  const claimed = store.get(job.id);
  if (!claimed || !['collecting', 'classifying'].includes(job.status) || claimed.status !== job.status ||
      claimed.runId !== job.runId || claimed.classificationAttempts !== job.classificationAttempts) {
    throw new Error('Stale Bright Data job claim');
  }
  job = claimed;
  const notifySafely = async (message: string) => {
    try { await notify(job, message); }
    catch (error) { console.warn('Bright Data notification failed:', error); }
  };
  let retryableClassification = false;
  let classificationStartedAt: number | undefined;
  const reportPath = path.join(directory, `${job.runId}_ai_group_report.json`);
  try {
    if (!process.env.DATABASE_PATH) throw new Error('DATABASE_PATH missing on worker');
    await fs.mkdir(directory, { recursive: true });
    const vars = {
      BRIGHTDATA_START_DATE: job.startDate, BRIGHTDATA_END_DATE: job.endDate,
      BRIGHTDATA_RECORD_BUDGET: String(job.budget), BRIGHTDATA_PER_GROUP_LIMIT: String(job.perGroupLimit),
      BRIGHTDATA_RUN_ID: job.runId, BRIGHTDATA_OUTPUT_DIR: directory,
      BRIGHTDATA_STRICT_BUDGET: 'true', BRIGHTDATA_CONTROL_JOB_ID: job.id,
      BRIGHTDATA_CONTROL_DB: store.dbPath,
    };
    const recovering = job.status === 'classifying';
    if (!recovering) {
      if (!process.env.BRIGHTDATA_API_KEY) throw new Error('BRIGHTDATA_API_KEY missing on worker');
      if (!job.resumeExisting) store.quota.assertAvailable(job.bucket, job.budget);
      await run('brightdata-batch-test', buildCollectionArgs(job), vars);
    }
    const raw = await fs.readFile(path.join(directory, `${job.runId}_summary.json`), 'utf8');
    const summary = JSON.parse(raw) as CollectionSummary;
    const current = store.get(job.id)!;
    if (!recovering && current.cancelRequested && summary.groupsAttempted < summary.totalGroups) {
      store.update(job.id, 'cancelled', { result: { recordsReceived: summary.recordsReceived, attempted: summary.groupsAttempted } });
      await notifySafely(`⏹ Bright Data остановлен перед следующим запросом. Получено ${summary.recordsReceived} записей. /brightdata status`);
      return;
    }
    validateCollection(job, summary);
    const scheduled = !job.resumeExisting && store.isScheduledJob(job.id);
    const acquisition = recovering
      ? { sourceRunId: job.result?.sourceRunId, acquiredAt: job.result?.acquiredAt }
      : scheduled ? { sourceRunId: job.runId, acquiredAt: new Date().toISOString() } : {};
    const collectionGroups = summary.results.map(({ name, url, status, recordsReceived, recordsReturned, httpStatus }) =>
      ({ name, url, status, recordsReceived, recordsReturned, httpStatus }));
    if (!recovering) store.beginClassification(job.id, { ...acquisition, recordsReceived: summary.recordsReceived, collectionGroups });
    if (recovering && (!scheduled || current.cancelRequested)) throw new Error('Classification recovery is not eligible');
    let rawDigest: string | undefined;
    if (scheduled) {
      const validated = store.get(job.id)!;
      rawDigest = await validateAcquisition(validated, store, directory, summary);
      store.update(job.id, 'classifying', { result: { ...validated.result, rawDigest } });
    }
    if (summary.recordsReceived === 0) {
      store.update(job.id, 'completed', { result: {
        ...acquisition, rawDigest, recordsReceived: 0, groupsAttempted: summary.groupsAttempted, empty: true,
        totalUniqueSupply: 0, totalUniqueDemand: 0, classificationCounts: {}, groupReports: [], collectionGroups,
      } });
      await notifySafely('✅ Bright Data: сбор завершён, новых записей от провайдера нет.');
      return;
    }
    const previousReport = await reportVersion(reportPath);
    if (scheduled && previousReport) {
      throw new Error('Prior classification report exists; canonical commit must be reviewed before replay');
    }
    if (recovering && store.get(job.id)?.cancelRequested) throw new Error('Classification recovery cancelled');
    retryableClassification = true;
    classificationStartedAt = Date.now();
    // Uses the existing AI router, dedup, extraction and canonical ingestion.
    await run('brightdata-classify', [], {
      ...vars, BRIGHTDATA_SOURCE_RUN_ID: job.runId, BRIGHTDATA_REPLAY_FILE: '',
      BRIGHTDATA_RUN_ID: `${job.runId}_ai`, CLASSIFY_LIMIT: '0', SKIP_LLM_EXTRACTION: 'false',
      ...(scheduled ? { BRIGHTDATA_API_KEY: '' } : {}),
    });
    // A successful child may already have committed canonical ingestion. Treat
    // inconsistent completion evidence as operator review, not a blind replay.
    retryableClassification = false;
    const currentReport = await reportVersion(reportPath);
    if (!currentReport || currentReport === previousReport) throw new Error('Missing or stale Bright Data classification report');
    const report = JSON.parse(await fs.readFile(reportPath, 'utf8')) as Record<string, unknown>;
    if (scheduled) validateReport(report, `${job.runId}_ai`, summary.recordsReceived);
    store.update(job.id, 'completed', { result: {
      ...acquisition, rawDigest, recordsReceived: summary.recordsReceived, groupsAttempted: summary.groupsAttempted,
      totalUniqueSupply: report.totalUniqueSupply, totalUniqueDemand: report.totalUniqueDemand,
      classificationCounts: report.classificationCounts, groupReports: report.reports, collectionGroups,
    } });
    await notifySafely(`✅ Bright Data: обработано ${summary.recordsReceived} постов из ${summary.groupsAttempted} групп. ` +
      `Уникальных предложений: ${report.totalUniqueSupply ?? 'нет данных'}; запросов: ${report.totalUniqueDemand ?? 'нет данных'}. ` +
      'AI, дедупликация и сохранение завершены. /brightdata status');
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    try {
      const evidencePath = path.join(directory, `${job.runId}_ai_ingestion_errors.json`);
      const stat = await fs.stat(evidencePath);
      if (classificationStartedAt === undefined || stat.mtimeMs < classificationStartedAt) throw new Error('Stale evidence');
      const raw = await fs.readFile(evidencePath, 'utf8');
      const evidence: unknown = JSON.parse(raw);
      if (evidence && typeof evidence === 'object' && 'runId' in evidence && evidence.runId === `${job.runId}_ai`
        && 'errors' in evidence && Array.isArray(evidence.errors)) {
        const categories = summarizeIngestionErrors(evidence.errors.filter((entry: unknown): entry is IngestionItemError =>
          Boolean(entry && typeof entry === 'object' && 'message' in entry && typeof entry.message === 'string')));
        message += `; ошибки сохранения: блокировка базы ${categories.locked ?? 0}, ограничения базы ${categories.constraint ?? 0}, другие ${categories.other ?? 0}`;
      }
    } catch { /* No private error evidence was produced for this failure. */ }
    const previous = store.get(job.id);
    if (previous?.status === 'classifying') {
      if (retryableClassification && store.isScheduledJob(job.id)) {
        // The classifier emits the report before canonical ingestion. Once it
        // exists, a crash can mean either rollback or a successful commit.
        try {
          if (await reportVersion(reportPath)) {
            retryableClassification = false;
            message += '; classification report exists, canonical commit requires review';
          }
        } catch {
          retryableClassification = false;
          message += '; cannot verify classification report state';
        }
      }
      store.classificationFailed(job.id, message, new Date(), retryableClassification);
    } else if (previous?.status === 'collecting') {
      const review = store.quota.hasJobRequests(job.id) || job.resumeExisting;
      store.update(job.id, review ? 'needs_review' : 'failed', { error: message });
    } else { throw error; }
    const status = store.get(job.id)?.status;
    console.error(`Bright Data ${job.id}: ${message}`);
    await notifySafely(`⚠️ Bright Data ${status === 'queued' ? 'повторит классификацию' : status === 'needs_review' ? 'требует проверки оператором' : 'ошибка сбора'}: ${message.slice(0, 300)}. /brightdata status`);
  }
}

async function main(): Promise<void> {
  const store = new BrightDataJobStore();
  let mediaDb: DatabaseSync | undefined;
  let mediaState: DatabaseSync | undefined;
  let mediaRun: Promise<void> | undefined;
  const interrupted = store.recoverInterrupted();
  if (interrupted) console.error(`Bright Data: recovered ${interrupted} interrupted jobs (classification retry or operator review)`);
  let stopping = false;
  process.once('SIGTERM', () => { stopping = true; });
  process.once('SIGINT', () => { stopping = true; });
  const tickMedia = (): void => {
    if (stopping || mediaRun || !process.env.DATABASE_PATH) return;
    mediaRun = (async () => {
      const databasePath = path.resolve(process.env.DATABASE_PATH!);
      const mediaDir = path.join(path.dirname(databasePath), 'brightdata');
      if (!mediaDb || !mediaState) {
        try {
          await fs.mkdir(mediaDir, { recursive: true, mode: 0o700 });
          await fs.access(databasePath);
          mediaDb = new DatabaseSync(databasePath);
          mediaDb.exec('PRAGMA busy_timeout=5000');
          mediaState = new DatabaseSync(path.join(mediaDir, 'media-state.sqlite'));
          await fs.chmod(path.join(mediaDir, 'media-state.sqlite'), 0o600);
          mediaState.exec('PRAGMA busy_timeout=5000');
        } catch (error) {
          mediaDb?.close(); mediaState?.close(); mediaDb = undefined; mediaState = undefined;
          throw error;
        }
      }
      await runBrightDataMediaCycle(mediaDb, mediaState, path.join(path.dirname(databasePath), 'media'));
    })().catch(error => { console.error('Bright Data media cycle failed:', error instanceof Error ? error.message : 'unknown error'); })
      .finally(() => { mediaRun = undefined; });
  };
  tickMedia();
  const mediaTimer = setInterval(tickMedia, 30_000);
  let lastRecovery = 0;
  try {
    while (!stopping) {
      if (Date.now() - lastRecovery >= 60000 && store.quota.openRequests().length) {
        lastRecovery = Date.now();
        try {
          await runScript('brightdata-batch-test', ['--recover-controlled'], {
            BRIGHTDATA_CONTROL_DB: process.env.BRIGHTDATA_CONTROL_DB ?? path.resolve('data/brightdata/control.sqlite'),
            BRIGHTDATA_OUTPUT_DIR: outputDir,
          });
        } catch (error) { console.warn('Bright Data GET recovery failed:', error); }
      }
      if (process.env.BRIGHTDATA_SCHEDULE_ENABLED === 'true') store.scheduleTick();
      const job = store.claimNext();
      if (job) {
        await executeJob(job, store);
      } else {
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
  } finally { clearInterval(mediaTimer); if (mediaRun) await mediaRun; mediaDb?.close(); mediaState?.close(); store.close(); }
}

if (require.main === module) main().catch((error) => { console.error(error); process.exitCode = 1; });
