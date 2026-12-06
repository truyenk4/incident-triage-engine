import type { Pool } from 'pg';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { pool as defaultPool } from '../db/client.js';
import { ticketTriageQueue } from '../queue/queues.js';
import { moveTicketToDlq } from './triage-processor.js';

// ── Constants & Types ──

const MAX_STUCK_RETRIES = 3;

interface StuckTicketRow {
  id: string;
  event_id: string;
  tenant_id: string;
  customer_id: string;
  order_id: string;
  retry_count: number;
}

// ── Watchdog Cron ──

/**
 * Scans every 2 minutes for tickets stuck in `PROCESSING` longer than 3 minutes,
 * resetting them to `PENDING` for re-enqueueing or moving exhausted tickets to DLQ.
 */
export class StuckWatchdog {
  private readonly dbPool: Pool;
  private readonly intervalMs: number;
  private readonly log = logger.child({ component: 'StuckWatchdog' });

  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  public constructor(
    dbPool: Pool = defaultPool,
    intervalMs = env.WATCHDOG_INTERVAL_MS,
  ) {
    this.dbPool = dbPool;
    this.intervalMs = intervalMs;
  }

  public start(): void {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => {
      void this.sweepOnce();
    }, this.intervalMs);
    this.log.info({ intervalMs: this.intervalMs }, 'StuckWatchdog started');
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.log.info('StuckWatchdog stopped');
    }
  }

  public async sweepOnce(): Promise<{ requeued: number; movedToDlq: number }> {
    if (this.running) {
      return { requeued: 0, movedToDlq: 0 };
    }
    this.running = true;
    const client = await this.dbPool.connect();
    let requeued = 0;
    let movedToDlq = 0;

    try {
      await client.query('BEGIN');
      const res = await client.query<StuckTicketRow>(
        `SELECT id, event_id, tenant_id, customer_id, order_id, retry_count
         FROM tickets
         WHERE status = 'PROCESSING'
           AND processing_started_at < NOW() - INTERVAL '3 minutes'
         FOR UPDATE SKIP LOCKED`,
      );

      const toRequeue: Array<StuckTicketRow & { nextRetry: number }> = [];
      const toDlq: StuckTicketRow[] = [];

      for (const row of res.rows) {
        if (row.retry_count < MAX_STUCK_RETRIES) {
          const nextRetry = row.retry_count + 1;
          await client.query(
            `UPDATE tickets
             SET status = 'PENDING',
                 retry_count = $1,
                 processing_started_at = NULL,
                 updated_at = NOW()
             WHERE id = $2`,
            [nextRetry, row.id],
          );
          toRequeue.push({ ...row, nextRetry });
        } else {
          toDlq.push(row);
        }
      }

      await client.query('COMMIT');

      for (const row of toRequeue) {
        await ticketTriageQueue.add(
          'triage-ticket',
          {
            ticketId: row.id,
            eventId: row.event_id,
            tenantId: row.tenant_id,
            customerId: row.customer_id,
            orderId: row.order_id,
          },
          { jobId: `${row.id}:watchdog:${String(row.nextRetry)}` },
        );
        requeued += 1;
        this.log.warn(
          { ticketId: row.id, retryCount: row.nextRetry },
          'Reset stuck PROCESSING ticket and re-enqueued',
        );
      }

      for (const row of toDlq) {
        await moveTicketToDlq(
          this.dbPool,
          {
            ticketId: row.id,
            eventId: row.event_id,
            tenantId: row.tenant_id,
            customerId: row.customer_id,
            orderId: row.order_id,
          },
          'Ticket stuck in PROCESSING > 3 minutes and exceeded max retries',
          row.retry_count,
          'stuck-watchdog',
        );
        movedToDlq += 1;
        this.log.error(
          { ticketId: row.id, retryCount: row.retry_count },
          'Moved stuck ticket to DLQ after exhausting retries',
        );
      }

      return { requeued, movedToDlq };
    } catch (err) {
      await client.query('ROLLBACK');
      this.log.error({ err }, 'StuckWatchdog sweep failed');
      return { requeued: 0, movedToDlq: 0 };
    } finally {
      client.release();
      this.running = false;
    }
  }
}

