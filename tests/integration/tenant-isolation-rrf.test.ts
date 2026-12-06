import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { WebWidgetAdapter } from '../../src/adapters/channel.adapter.js';
import { buildDeterministicEmbedding } from '../../src/ai/embeddings.js';
import { HybridSearchService } from '../../src/ai/hybrid-search.js';
import { pool } from '../../src/db/client.js';
import { closeQueueResources, redis, ticketTriageDlq, ticketTriageQueue } from '../../src/queue/queues.js';
import { OutboxProcessor } from '../../src/worker/outbox-processor.js';
import { StuckWatchdog } from '../../src/worker/stuck-watchdog.js';

const TENANT_SHOE_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_TECH_ID = '22222222-2222-4222-8222-222222222222';
const ORDER_SHOE_ID = '33331111-1111-4111-8111-111111111101';

const SHOE_DOC_IDS = new Set([
  'aaaa1111-1111-4111-8111-111111111101',
  'aaaa1111-1111-4111-8111-111111111102',
  'aaaa1111-1111-4111-8111-111111111103',
]);

const TECH_DOC_IDS = new Set([
  'bbbb2222-2222-4222-8222-222222222201',
  'bbbb2222-2222-4222-8222-222222222202',
]);

describe('Tenant Isolation in Hybrid Search (RRF), OutboxProcessor & StuckWatchdog', () => {
  const hybridSearch = new HybridSearchService(pool);
  const createdTicketIds: string[] = [];
  const createdWidgetKeys: string[] = [];

  afterAll(async () => {
    for (const id of createdTicketIds) {
      const retryJob = await ticketTriageQueue.getJob(`${id}:watchdog:1`);
      if (retryJob) {
        try {
          await retryJob.remove();
        } catch {
          // Ignore if a live worker container claimed the job.
        }
      }
    }
    const dlqJobs = await ticketTriageDlq.getJobs(['waiting', 'delayed', 'completed']);
    for (const job of dlqJobs) {
      if (createdTicketIds.includes(job.data.ticketId)) {
        await job.remove();
      }
    }

    if (createdTicketIds.length > 0) {
      await pool.query('DELETE FROM outbox_events WHERE ticket_id = ANY($1::uuid[])', [
        createdTicketIds,
      ]);
      await pool.query('DELETE FROM ai_audit_logs WHERE ticket_id = ANY($1::uuid[])', [
        createdTicketIds,
      ]);
      await pool.query('DELETE FROM tickets WHERE id = ANY($1::uuid[])', [
        createdTicketIds,
      ]);
    }
    for (const key of createdWidgetKeys) {
      await redis.del(key);
    }

    await closeQueueResources();
    await pool.end();
  });

  it('returns only Tenant A policy chunks even when query uses Tenant B keywords', async () => {
    const query = 'tai nghe bàn phím điện tử TechZone bảo hành 15 ngày';
    const hits = await hybridSearch.searchPolicies(
      TENANT_SHOE_ID,
      query,
      buildDeterministicEmbedding(query),
      3,
    );

    expect(hits.length).toBeGreaterThan(0);
    expect(hits.length).toBeLessThanOrEqual(3);
    for (const hit of hits) {
      expect(SHOE_DOC_IDS.has(hit.id)).toBe(true);
      expect(TECH_DOC_IDS.has(hit.id)).toBe(false);
    }
  });

  it('returns only Tenant B policy chunks even when query uses Tenant A keywords', async () => {
    const query = 'đổi size giày Sneaker Hub tất cổ cao';
    const hits = await hybridSearch.searchPolicies(
      TENANT_TECH_ID,
      query,
      buildDeterministicEmbedding(query),
      3,
    );

    expect(hits.length).toBeGreaterThan(0);
    expect(hits.length).toBeLessThanOrEqual(2);
    for (const hit of hits) {
      expect(TECH_DOC_IDS.has(hit.id)).toBe(true);
      expect(SHOE_DOC_IDS.has(hit.id)).toBe(false);
    }
  });

  it('processes PENDING outbox_events into PROCESSED via WebWidgetAdapter', async () => {
    const eventId = `evt-outbox-${randomUUID()}`;
    const ticketRes = await pool.query<{ id: string }>(
      `INSERT INTO tickets (event_id, tenant_id, customer_id, order_id, message, status)
       VALUES ($1, $2, 'cust-shoe-01', $3, 'Test outbox', 'RESOLVED')
       RETURNING id`,
      [eventId, TENANT_SHOE_ID, ORDER_SHOE_ID],
    );
    const ticketId = ticketRes.rows[0]?.id;
    if (!ticketId) {
      throw new Error('Failed to create ticket for outbox test');
    }
    createdTicketIds.push(ticketId);
    createdWidgetKeys.push(`widget:messages:${TENANT_SHOE_ID}:${ticketId}`);

    await pool.query(
      `INSERT INTO outbox_events (tenant_id, ticket_id, event_type, channel, payload, status)
       VALUES ($1, $2, 'CUSTOMER_REPLY', 'web-widget', $3::jsonb, 'PENDING')`,
      [
        TENANT_SHOE_ID,
        ticketId,
        JSON.stringify({
          customerId: 'cust-shoe-01',
          orderId: ORDER_SHOE_ID,
          message: 'Tin nhắn từ OutboxProcessor',
        }),
      ],
    );

    const adapter = new WebWidgetAdapter(redis);
    const processor = new OutboxProcessor(pool, adapter, 60_000);
    const count = await processor.pollOnce();
    expect(count).toBeGreaterThanOrEqual(1);

    const outboxRow = await pool.query<{ status: string; processed_at: Date | null }>(
      'SELECT status, processed_at FROM outbox_events WHERE ticket_id = $1',
      [ticketId],
    );
    expect(outboxRow.rows[0]?.status).toBe('PROCESSED');
    expect(outboxRow.rows[0]?.processed_at).not.toBeNull();

    const messages = await adapter.getMessages(TENANT_SHOE_ID, ticketId);
    expect(messages[0]?.message).toBe('Tin nhắn từ OutboxProcessor');
  });

  it('recovers stuck PROCESSING > 3 min tickets and moves exhausted tickets to DLQ', async () => {
    const stuckRetryEventId = `evt-stuck-retry-${randomUUID()}`;
    const stuckDlqEventId = `evt-stuck-dlq-${randomUUID()}`;

    const res1 = await pool.query<{ id: string }>(
      `INSERT INTO tickets
         (event_id, tenant_id, customer_id, order_id, message, status, retry_count, processing_started_at)
       VALUES ($1, $2, 'cust-shoe-01', $3, 'Stuck retryable', 'PROCESSING', 0, NOW() - INTERVAL '5 minutes')
       RETURNING id`,
      [stuckRetryEventId, TENANT_SHOE_ID, ORDER_SHOE_ID],
    );
    const res2 = await pool.query<{ id: string }>(
      `INSERT INTO tickets
         (event_id, tenant_id, customer_id, order_id, message, status, retry_count, processing_started_at)
       VALUES ($1, $2, 'cust-shoe-01', $3, 'Stuck exhausted', 'PROCESSING', 3, NOW() - INTERVAL '5 minutes')
       RETURNING id`,
      [stuckDlqEventId, TENANT_SHOE_ID, ORDER_SHOE_ID],
    );

    const retryTicketId = res1.rows[0]?.id;
    const dlqTicketId = res2.rows[0]?.id;
    if (!retryTicketId || !dlqTicketId) {
      throw new Error('Failed to create stuck tickets');
    }
    createdTicketIds.push(retryTicketId, dlqTicketId);

    const watchdog = new StuckWatchdog(pool, 120_000);
    const summary = await watchdog.sweepOnce();
    expect(summary.requeued).toBeGreaterThanOrEqual(1);
    expect(summary.movedToDlq).toBeGreaterThanOrEqual(1);

    const t1 = await pool.query<{ status: string; retry_count: number }>(
      'SELECT status, retry_count FROM tickets WHERE id = $1',
      [retryTicketId],
    );
    expect(t1.rows[0]?.retry_count).toBe(1);
    expect(['PENDING', 'PROCESSING', 'RESOLVED', 'NEEDS_HUMAN_APPROVAL']).toContain(
      t1.rows[0]?.status,
    );

    const t2 = await pool.query<{ status: string }>(
      'SELECT status FROM tickets WHERE id = $1',
      [dlqTicketId],
    );
    expect(t2.rows[0]?.status).toBe('FAILED_DLQ');
  });
});

