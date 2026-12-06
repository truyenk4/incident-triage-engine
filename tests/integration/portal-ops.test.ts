import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApiServer } from '../../src/api/server.js';
import { pool } from '../../src/db/client.js';
import {
  buildBullMqConnectionOptions,
  closeQueueResources,
} from '../../src/queue/queues.js';

const TENANT_SHOE_ID = '11111111-1111-4111-8111-111111111111';

describe('Portal & Ops API Routes (Approve via RefundService, Reject, Metrics, DLQ)', () => {
  let app: FastifyInstance;
  const testCustomerId = `cust-ops-${randomUUID()}`;
  let testOrderId = '';
  const createdTicketIds: string[] = [];

  beforeAll(async () => {
    app = buildApiServer();
    await app.ready();

    const orderRes = await pool.query<{ id: string }>(
      `INSERT INTO orders (tenant_id, order_code, customer_id, status, total_amount, refunded_amount, delivered_at)
       VALUES ($1, $2, $3, 'DELIVERED', 800000, 0, NOW())
       RETURNING id`,
      [TENANT_SHOE_ID, `ORD-OPS-${randomUUID().slice(0, 8)}`, testCustomerId],
    );
    testOrderId = orderRes.rows[0]?.id ?? '';
    await pool.query(
      'INSERT INTO customer_wallets (tenant_id, customer_id, balance) VALUES ($1, $2, 0)',
      [TENANT_SHOE_ID, testCustomerId],
    );
  });

  afterAll(async () => {
    if (createdTicketIds.length > 0) {
      await pool.query('DELETE FROM outbox_events WHERE ticket_id = ANY($1::uuid[])', [
        createdTicketIds,
      ]);
      await pool.query('DELETE FROM ai_audit_logs WHERE ticket_id = ANY($1::uuid[])', [
        createdTicketIds,
      ]);
      await pool.query('DELETE FROM wallet_transactions WHERE ticket_id = ANY($1::uuid[])', [
        createdTicketIds,
      ]);
      await pool.query('DELETE FROM tickets WHERE id = ANY($1::uuid[])', [
        createdTicketIds,
      ]);
    }
    if (testOrderId) {
      await pool.query('DELETE FROM orders WHERE id = $1', [testOrderId]);
    }
    await pool.query(
      'DELETE FROM customer_wallets WHERE tenant_id = $1 AND customer_id = $2',
      [TENANT_SHOE_ID, testCustomerId],
    );

    await app.close();
    await closeQueueResources();
    await pool.end();
  });

  it('returns seeded tenants, orders, and policy titles on GET /api/v1/portal/tenants', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/portal/tenants' });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ tenants: Array<{ id: string; orders: unknown[]; policies: unknown[] }> }>();
    expect(body.tenants.length).toBeGreaterThanOrEqual(2);
    const shoe = body.tenants.find((t) => t.id === TENANT_SHOE_ID);
    expect(shoe).toBeDefined();
    expect(shoe?.orders.length).toBeGreaterThanOrEqual(4);
    expect(shoe?.policies.length).toBe(3);
  });

  it('approves and rejects NEEDS_HUMAN_APPROVAL tickets atomically and exposes metrics & dlq', async () => {
    const tApproveRes = await pool.query<{ id: string }>(
      `INSERT INTO tickets
         (event_id, tenant_id, customer_id, order_id, message, status, proposed_action, proposed_refund_amount, proposed_reason)
       VALUES ($1, $2, $3, $4, 'Xin hoàn 350k', 'NEEDS_HUMAN_APPROVAL', 'issueWalletRefund', 350000, 'Vượt ngưỡng 200k')
       RETURNING id`,
      [`evt-approve-${randomUUID()}`, TENANT_SHOE_ID, testCustomerId, testOrderId],
    );
    const tRejectRes = await pool.query<{ id: string }>(
      `INSERT INTO tickets
         (event_id, tenant_id, customer_id, order_id, message, status, proposed_action, proposed_refund_amount, proposed_reason)
       VALUES ($1, $2, $3, $4, 'Xin hoàn 300k không hợp lệ', 'NEEDS_HUMAN_APPROVAL', 'issueWalletRefund', 300000, 'Vượt ngưỡng 200k')
       RETURNING id`,
      [`evt-reject-${randomUUID()}`, TENANT_SHOE_ID, testCustomerId, testOrderId],
    );

    const approveTicketId = tApproveRes.rows[0]?.id ?? '';
    const rejectTicketId = tRejectRes.rows[0]?.id ?? '';
    createdTicketIds.push(approveTicketId, rejectTicketId);

    const listRes = await app.inject({
      method: 'GET',
      url: `/api/v1/ops/approvals?tenantId=${TENANT_SHOE_ID}`,
    });
    expect(listRes.statusCode).toBe(200);
    const approvalsBody = listRes.json<{ approvals: Array<{ id: string }> }>();
    expect(approvalsBody.approvals.some((a) => a.id === approveTicketId)).toBe(true);

    const approveRes = await app.inject({
      method: 'POST',
      url: `/api/v1/ops/tickets/${approveTicketId}/approve`,
      payload: { tenantId: TENANT_SHOE_ID, reviewerId: 'ops-tester' },
    });
    expect(approveRes.statusCode).toBe(200);
    expect(approveRes.json()).toMatchObject({
      status: 'approved',
      ticketId: approveTicketId,
      newBalance: 350000,
      remainingRefundable: 450000,
    });

    const rejectRes = await app.inject({
      method: 'POST',
      url: `/api/v1/ops/tickets/${rejectTicketId}/reject`,
      payload: {
        tenantId: TENANT_SHOE_ID,
        reviewerId: 'ops-tester',
        reason: 'Sản phẩm đã qua sử dụng ngoài trời',
      },
    });
    expect(rejectRes.statusCode).toBe(200);
    expect(rejectRes.json()).toEqual({ status: 'rejected', ticketId: rejectTicketId });

    const portalTicketRes = await app.inject({
      method: 'GET',
      url: `/api/v1/portal/tickets/${approveTicketId}?tenantId=${TENANT_SHOE_ID}`,
    });
    expect(portalTicketRes.statusCode).toBe(200);
    expect(portalTicketRes.json<{ ticket: { status: string; walletBalance: number } }>().ticket).toMatchObject({
      status: 'RESOLVED',
      walletBalance: 350000,
    });

    const [dlqRes, metricsRes] = await Promise.all([
      app.inject({ method: 'GET', url: '/api/v1/ops/dlq' }),
      app.inject({ method: 'GET', url: `/api/v1/ops/metrics?tenantId=${TENANT_SHOE_ID}` }),
    ]);
    expect(dlqRes.statusCode).toBe(200);
    expect(metricsRes.statusCode).toBe(200);
    expect(
      metricsRes.json<{ summary: { humanApprovals: number; humanRejections: number } }>().summary
        .humanApprovals,
    ).toBeGreaterThanOrEqual(1);
    expect(
      metricsRes.json<{ summary: { humanApprovals: number; humanRejections: number } }>().summary
        .humanRejections,
    ).toBeGreaterThanOrEqual(1);
  });

  it('serves Swagger UI and OpenAPI JSON schema at /docs and /docs/json', async () => {
    const [uiRes, jsonRes] = await Promise.all([
      app.inject({ method: 'GET', url: '/docs/' }),
      app.inject({ method: 'GET', url: '/docs/json' }),
    ]);

    expect(uiRes.statusCode).toBe(200);
    expect(uiRes.headers['content-type']).toContain('text/html');
    expect(jsonRes.statusCode).toBe(200);

    const spec = jsonRes.json<{ openapi: string; paths: Record<string, unknown> }>();
    expect(spec.openapi).toMatch(/^3\./);
    expect(spec.paths['/api/v1/webhooks/tickets']).toBeDefined();
    expect(spec.paths['/api/v1/portal/tenants']).toBeDefined();
    expect(spec.paths['/api/v1/ops/approvals']).toBeDefined();
    expect(spec.paths['/api/v1/ops/tickets/{ticketId}/approve']).toBeDefined();
  });

  it('enables CORS headers and configures Upstash rediss:// TLS + maxRetriesPerRequest: null', async () => {
    const corsRes = await app.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: { origin: 'https://incident-triage.vercel.app' },
    });
    expect(corsRes.statusCode).toBe(200);
    expect(corsRes.headers['access-control-allow-origin']).toBe(
      'https://incident-triage.vercel.app',
    );

    const upstashOpts = buildBullMqConnectionOptions(
      'rediss://default:secret@my-redis.upstash.io:6379',
    ) as { maxRetriesPerRequest?: number | null; tls?: unknown };
    expect(upstashOpts.maxRetriesPerRequest).toBeNull();
    expect(upstashOpts.tls).toEqual({});
  });
});

