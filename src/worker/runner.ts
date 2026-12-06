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

async function startWorker(): Promise<void> {
  const log = logger.child({ process: 'worker-server' });
  const processor = new TriageProcessor({ dbPool: pool });
  const outboxProcessor = new OutboxProcessor(pool);
  const stuckWatchdog = new StuckWatchdog(pool);

  const worker = new Worker<TicketTriageJobPayload>(
    TICKET_TRIAGE_QUEUE,
    async (job) => {
      await processor.process(job.data);
    },
    {
      connection: buildBullMqConnectionOptions(),
      concurrency: 5,
    },
  );

  worker.on('failed', (job, err) => {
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

  await worker.waitUntilReady();

  outboxProcessor.start();
  stuckWatchdog.start();

  const shutdown = async (signal: string): Promise<void> => {
    log.info({ signal }, 'Shutting down worker-server');
    outboxProcessor.stop();
    stuckWatchdog.stop();
    await worker.close();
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

  log.info({ queue: TICKET_TRIAGE_QUEUE }, 'worker-server started');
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
