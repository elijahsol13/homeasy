import { createContainer } from './container';
import { runMigrations } from './database/migrate';
import { startApiServer } from './modules/api/server';
import { closeDatabase } from './database/db';
import { env } from './config/env';

export async function runApi(): Promise<void> {
  const container = createContainer();

  // Ensure DB schema is up to date
  runMigrations(container.db);

  const app = await startApiServer(container);
  if (env.BOT_DELIVERY_MODE === 'webhook' && env.CANONICAL_ALERTS_ENABLED) {
    container.canonicalAlertsService.start();
  }
  if (env.BOT_DELIVERY_MODE === 'webhook' && env.ADMIN_REVIEW_ALERTS_ENABLED) {
    container.canonicalReviewAlertsService.start();
  }
  if (env.BOT_DELIVERY_MODE === 'webhook' && env.WEEKLY_SOURCE_REPORT_ENABLED) {
    container.weeklySourceReportService.start();
  }

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`\n⚡ Received ${signal} — shutting down API server...`);
    let weeklyFailed = false;
    try {
      await container.weeklySourceReportService.stop();
    } catch {
      weeklyFailed = true;
      console.warn('[WeeklySourceReport] Shutdown failed');
    }
    await app.close();
    await container.canonicalAlertsService.stop();
    await container.canonicalReviewAlertsService.stop();
    await container.analyticsRepo.shutdown();
    closeDatabase(container.db);
    process.exit(weeklyFailed ? 1 : 0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

if (require.main === module) {
  runApi().catch((err) => {
    console.error('Fatal error starting HomEasy API:', err);
    process.exit(1);
  });
}

