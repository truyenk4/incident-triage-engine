import { pathToFileURL } from 'node:url';
import { Worker } from 'bullmq';
import { logger } from '../config/logger.js';
import { pool } from '../db/client.js';
import {
  TICKET_TRIAGE_QUEUE,
  buildBullMqConnectionOptions,
  closeQueueResources,
  type TicketTriageJobPayload,
} from '../queue/queues.js';
import { OutboxProcessor } from './outbox-processor.js';
import { StuckWatchdog } from './stuck-watchdog.js';
import { TriageProcessor, moveTicketToDlq } from './triage-processor.js';

// ── Worker Runner ──

/**
 * Starts the BullMQ triage worker, Outbox processor, and StuckWatchdog cron,
 * returning a graceful teardown callback reusable by standalone and embedded modes.
 */
export async function startWorkerRuntime(): Promise<() => Promise<void>> {
  const log = logger.child({ process: 'worker-server' });
  const processor = new TriageProcessor({ dbPool: pool });
  const outboxProcessor = new OutboxProcessor(pool);
  const stuckWatchdog = new StuckWatchdog(pool);

  const triageWorker = new Worker<TicketTriageJobPayload>(
    TICKET_TRIAGE_QUEUE,
    async (job) => {
      await processor.process(job.data);
    },
    {
      connection: buildBullMqConnectionOptions(),
      concurrency: 5,
    },
  );

  triageWorker.on('failed', (job, err) => {
    if (!job) {
      return;
    }
    const maxAttempts = job.opts.attempts ?? 3;
    log.error(
      {
        jobId: job.id,
        ticketId: job.data.ticketId,
        attemptsMade: job.attemptsMade,
        maxAttempts,
        err,
      },
      'BullMQ triage job failed',
    );

    if (job.attemptsMade >= maxAttempts) {
      void moveTicketToDlq(
        pool,
        job.data,
        err.message,
        job.attemptsMade,
        'worker-exhausted',
      ).catch((dlqErr: unknown) => {
        log.error({ dlqErr, ticketId: job.data.ticketId }, 'Failed moving job to DLQ');
      });
    }
  });

  await triageWorker.waitUntilReady();

  outboxProcessor.start();
  stuckWatchdog.start();

  log.info({ queue: TICKET_TRIAGE_QUEUE }, 'worker runtime started');

  return async () => {
    outboxProcessor.stop();
    stuckWatchdog.stop();
    await triageWorker.close();
  };
}

async function startWorker(): Promise<void> {
  const stopWorker = await startWorkerRuntime();

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, 'Shutting down worker-server');
    await stopWorker();
    await closeQueueResources();
    await pool.end();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  startWorker().catch((err: unknown) => {
    logger.error({ err }, 'worker-server failed to start');
    process.exit(1);
  });
}
