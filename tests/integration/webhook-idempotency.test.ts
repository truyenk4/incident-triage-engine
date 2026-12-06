import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApiServer } from '../../src/api/server.js';
import { WebWidgetAdapter } from '../../src/adapters/channel.adapter.js';
import { pool } from '../../src/db/client.js';
import {
  closeQueueResources,
  redis,
  ticketTriageQueue,
} from '../../src/queue/queues.js';

// ── Seeded Fixtures (from src/db/seed.ts) ──

const TENANT_SHOE_ID = '11111111-1111-4111-8111-111111111111';
const ORDER_SHOE_DELIVERED_ID = '33331111-1111-4111-8111-111111111101';
const ORDER_TECH_DELIVERED_ID = '33332222-2222-4222-8222-222222222201';

// ── Integration Suite ──

describe('Webhook Intake, Idempotency & BullMQ Enqueue', () => {
  let app: FastifyInstance;
  const createdEventIds: string[] = [];
  const createdTicketIds: string[] = [];
  const createdWidgetKeys: string[] = [];

  beforeAll(async () => {
    app = buildApiServer();
    await app.ready();
    // Warm DB & Redis connections before timing latency-sensitive assertion.
    await app.inject({ method: 'GET', url: '/api/v1/health' });
  });

  afterAll(async () => {
    for (const ticketId of createdTicketIds) {
      const job = await ticketTriageQueue.getJob(ticketId);
      if (job) {
        try {
          await job.remove();
        } catch {
          // Ignore if a live worker container is currently holding the lock.
        }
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
    for (const eventId of createdEventIds) {
      await redis.del(`idem:webhook:${eventId}`);
    }
    for (const key of createdWidgetKeys) {
      await redis.del(key);
    }

    await app.close();
    await closeQueueResources();
    await pool.end();
  });

  it('reports postgres and redis up on GET /api/v1/health', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', postgres: 'up', redis: 'up' });
  });

  it('accepts a new complaint in < 50ms, persists PENDING ticket, and enqueues BullMQ job', async () => {
    const eventId = `evt-test-${randomUUID()}`;
    createdEventIds.push(eventId);

    const startedAt = performance.now();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/tickets',
      payload: {
        event_id: eventId,
        tenant_id: TENANT_SHOE_ID,
        customer_id: 'cust-shoe-01',
        order_id: ORDER_SHOE_DELIVERED_ID,
        message: 'Sản phẩm bị thiếu tất tặng kèm, hỗ trợ giúp mình nhé.',
      },
    });
    const elapsedMs = performance.now() - startedAt;

    expect(res.statusCode).toBe(202);
    expect(elapsedMs).toBeLessThan(50);

    const body = res.json<{ status: string; ticketId: string; eventId: string }>();
    expect(body.status).toBe('accepted');
    expect(body.eventId).toBe(eventId);
    expect(body.ticketId).toBeTruthy();
    createdTicketIds.push(body.ticketId);

    const dbRes = await pool.query<{ status: string; tenant_id: string }>(
      'SELECT status, tenant_id FROM tickets WHERE id = $1',
      [body.ticketId],
    );
    expect(dbRes.rowCount).toBe(1);
    expect(dbRes.rows[0]?.status).toBe('PENDING');
    expect(dbRes.rows[0]?.tenant_id).toBe(TENANT_SHOE_ID);

    const queuedJob = await ticketTriageQueue.getJob(body.ticketId);
    expect(queuedJob).toBeDefined();
    expect(queuedJob?.data.eventId).toBe(eventId);
    expect(queuedJob?.data.tenantId).toBe(TENANT_SHOE_ID);
  });

  it('returns 200 duplicate via Redis fast-path and DB UNIQUE fallback without duplicating ticket or job', async () => {
    const eventId = `evt-dup-${randomUUID()}`;
    createdEventIds.push(eventId);

    const payload = {
      event_id: eventId,
      tenant_id: TENANT_SHOE_ID,
      customer_id: 'cust-shoe-01',
      order_id: ORDER_SHOE_DELIVERED_ID,
      message: 'Kiểm tra trùng lặp webhook event_id.',
    };

    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/tickets',
      payload,
    });
    expect(first.statusCode).toBe(202);
    const firstBody = first.json<{ ticketId: string }>();
    createdTicketIds.push(firstBody.ticketId);

    // 1. Redis fast-path duplicate
    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/tickets',
      payload,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({
      status: 'duplicate',
      eventId,
      ticketId: firstBody.ticketId,
    });

    // 2. Evict Redis key and verify DB UNIQUE(event_id) fallback
    await redis.del(`idem:webhook:${eventId}`);
    const third = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/tickets',
      payload,
    });
    expect(third.statusCode).toBe(200);
    expect(third.json()).toEqual({
      status: 'duplicate',
      eventId,
      ticketId: firstBody.ticketId,
    });

    const countRes = await pool.query<{ total: string }>(
      'SELECT COUNT(*)::text AS total FROM tickets WHERE event_id = $1',
      [eventId],
    );
    expect(Number(countRes.rows[0]?.total)).toBe(1);
  });

  it('rejects malformed payload with 400 via Zod validation', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/tickets',
      payload: {
        event_id: '',
        tenant_id: 'not-a-uuid',
        customer_id: 'cust-shoe-01',
        order_id: ORDER_SHOE_DELIVERED_ID,
        message: '',
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects cross-tenant order reference with 400 and leaves no idempotency lock', async () => {
    const eventId = `evt-xtenant-${randomUUID()}`;
    createdEventIds.push(eventId);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/tickets',
      payload: {
        event_id: eventId,
        tenant_id: TENANT_SHOE_ID,
        customer_id: 'cust-shoe-01',
        order_id: ORDER_TECH_DELIVERED_ID,
        message: 'Đơn hàng thuộc tenant khác.',
      },
    });
    expect(res.statusCode).toBe(400);

    const lockExists = await redis.exists(`idem:webhook:${eventId}`);
    expect(lockExists).toBe(0);
  });

  it('persists and reads outbound messages via WebWidgetAdapter', async () => {
    const adapter = new WebWidgetAdapter(redis);
    const ticketId = randomUUID();
    createdWidgetKeys.push(`widget:messages:${TENANT_SHOE_ID}:${ticketId}`);

    const result = await adapter.sendMessage({
      tenantId: TENANT_SHOE_ID,
      ticketId,
      customerId: 'cust-shoe-01',
      orderId: ORDER_SHOE_DELIVERED_ID,
      eventType: 'CUSTOMER_REPLY',
      message: 'Yêu cầu của bạn đã được tiếp nhận.',
    });

    expect(result.externalMessageId).toBeTruthy();
    const messages = await adapter.getMessages(TENANT_SHOE_ID, ticketId);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.message).toBe('Yêu cầu của bạn đã được tiếp nhận.');
  });
});

