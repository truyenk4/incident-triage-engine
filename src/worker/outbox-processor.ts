import type { Pool } from 'pg';
import {
  WebWidgetAdapter,
  type ChannelAdapter,
  type OutboundChannelEventType,
} from '../adapters/channel.adapter.js';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { pool as defaultPool } from '../db/client.js';

// ── Constants & Types ──

const MAX_OUTBOX_RETRIES = 5;

interface OutboxRow {
  id: string;
  tenant_id: string;
  ticket_id: string;
  event_type: OutboundChannelEventType;
  payload: {
    customerId: string;
    orderId: string;
    message: string;
    refundAmount?: number;
  };
  retry_count: number;
}

// ── Outbox Poller ──

/**
 * Periodically claims `PENDING` outbox_events using `FOR UPDATE SKIP LOCKED`
 * and delivers them through the configured `ChannelAdapter`, marking rows
 * `PROCESSED` or incrementing `retry_count`.
 */
export class OutboxProcessor {
  private readonly dbPool: Pool;
  private readonly channelAdapter: ChannelAdapter;
  private readonly intervalMs: number;
  private readonly log = logger.child({ component: 'OutboxProcessor' });

  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  public constructor(
    dbPool: Pool = defaultPool,
    channelAdapter: ChannelAdapter = new WebWidgetAdapter(),
    intervalMs = env.OUTBOX_POLL_INTERVAL_MS,
  ) {
    this.dbPool = dbPool;
    this.channelAdapter = channelAdapter;
    this.intervalMs = intervalMs;
  }

  public start(): void {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, this.intervalMs);
    this.log.info({ intervalMs: this.intervalMs }, 'OutboxProcessor started');
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.log.info('OutboxProcessor stopped');
    }
  }

  public async pollOnce(): Promise<number> {
    if (this.running) {
      return 0;
    }
    this.running = true;
    const client = await this.dbPool.connect();
    let processedCount = 0;

    try {
      await client.query('BEGIN');
      const res = await client.query<OutboxRow>(
        `SELECT id, tenant_id, ticket_id, event_type, payload, retry_count
         FROM outbox_events
         WHERE status = 'PENDING'
         ORDER BY created_at ASC
         LIMIT 20
         FOR UPDATE SKIP LOCKED`,
      );

      for (const row of res.rows) {
        try {
          await this.channelAdapter.sendMessage({
            tenantId: row.tenant_id,
            ticketId: row.ticket_id,
            customerId: row.payload.customerId,
            orderId: row.payload.orderId,
            eventType: row.event_type,
            message: row.payload.message,
            ...(row.payload.refundAmount !== undefined
              ? { refundAmount: row.payload.refundAmount }
              : {}),
          });

          await client.query(
            `UPDATE outbox_events
             SET status = 'PROCESSED', processed_at = NOW()
             WHERE id = $1`,
            [row.id],
          );
          processedCount += 1;
        } catch (err) {
          const nextRetry = row.retry_count + 1;
          const nextStatus = nextRetry >= MAX_OUTBOX_RETRIES ? 'FAILED' : 'PENDING';
          await client.query(
            `UPDATE outbox_events
             SET retry_count = $1, status = $2
             WHERE id = $3`,
            [nextRetry, nextStatus, row.id],
          );
          this.log.warn(
            { err, outboxId: row.id, nextRetry, nextStatus },
            'Outbox dispatch failed; updated retry_count',
          );
        }
      }

      await client.query('COMMIT');
      return processedCount;
    } catch (err) {
      await client.query('ROLLBACK');
      this.log.error({ err }, 'OutboxProcessor tick failed');
      return 0;
    } finally {
      client.release();
      this.running = false;
    }
  }
}
