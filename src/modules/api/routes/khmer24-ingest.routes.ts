import type { FastifyPluginAsync } from 'fastify';
import type { AppContainer } from '../../../container';
import { env } from '../../../config/env';
import { khmer24BatchSchema } from '../../parser/khmer24-batch-schema';
import { ingestKhmer24Listings } from '../../parser/khmer24-ingestion';
import { initKhmer24RunReceipts, receiveKhmer24Run, Khmer24ReceiptConflict, Khmer24BatchReplay,
  prepareKhmer24BatchReceipt } from '../../../database/khmer24-run-receipts';
import { KHMER24_RUN_SUMMARY_PATH, khmer24RunSummarySchema } from '../../parser/khmer24-run-summary';
import { constantTimeBearer, logIngestionBatch, notifyIngestionFailure } from './internal-ingest-helpers';


export const khmer24IngestRoutes: FastifyPluginAsync<{ container: AppContainer }> = async (app, { container }) => {
  initKhmer24RunReceipts(container.db);
  app.post(KHMER24_RUN_SUMMARY_PATH, {
    bodyLimit: 4096,
    config: { cors: false, rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    if (!env.K24_INGEST_TOKEN) return reply.code(503).send({ error: 'Khmer24 import not configured' });
    if (!constantTimeBearer(request.headers.authorization, env.K24_INGEST_TOKEN)) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
    const parsed = khmer24RunSummarySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid Khmer24 run summary' });
    try {
      return reply.send(receiveKhmer24Run(container.db, parsed.data));
    } catch (error) {
      if (error instanceof Khmer24ReceiptConflict) return reply.code(409).send({ error: 'Conflicting Khmer24 run summary' });
      throw error;
    }
  });
  app.post('/api/v1/internal/khmer24/ingest', {
    bodyLimit: 1024 * 1024,
    config: { cors: false, rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    if (!env.K24_INGEST_TOKEN) return reply.code(503).send({ error: 'Khmer24 import not configured' });
    if (!constantTimeBearer(request.headers.authorization, env.K24_INGEST_TOKEN)) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
    const parsed = khmer24BatchSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid Khmer24 batch' });

    const startedAt = Date.now();
    const acquisition = parsed.data.runId && parsed.data.batchId && parsed.data.acquiredAt ? {
      runId: parsed.data.runId, batchId: parsed.data.batchId, acquiredAt: parsed.data.acquiredAt,
    } : undefined;
    const receipt = acquisition && prepareKhmer24BatchReceipt(container.db, acquisition, parsed.data, parsed.data.listings.length);
    let result: Awaited<ReturnType<typeof ingestKhmer24Listings>>;
    try {
      receipt?.check();
      result = await ingestKhmer24Listings(container, parsed.data.listings, false, acquisition, receipt);
    } catch (error) {
      if (error instanceof Khmer24BatchReplay) return reply.send(error.ack);
      if (error instanceof Khmer24ReceiptConflict) return reply.code(409).send({ error: 'Conflicting Khmer24 batch' });
      request.log.warn({ event: 'ingestion_batch_failed', source: 'khmer24', elapsedMs: Date.now() - startedAt },
        'Ingestion batch crashed');
      await notifyIngestionFailure(request.log, container.alertService, 'khmer24');
      throw error;
    }
    logIngestionBatch(request.log, 'khmer24', result, startedAt);
    await notifyIngestionFailure(request.log, container.alertService, 'khmer24', result);
    const summary = {
      newSourceItems: result.newSourceItems,
      updatedSourceItems: result.updatedSourceItems,
      unchangedSourceItems: result.unchangedSourceItems,
      errors: result.errors,
      ...acquisition,
    };
    // Sender retains failed batches for idempotent replay.
    if (result.errors.length) return reply.code(503).send(summary);
    return reply.send(summary);
  });
};
