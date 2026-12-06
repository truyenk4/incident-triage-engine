import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { pool } from '../../src/db/client.js';
import { RefundService } from '../../src/domain/refund-service.js';

const TENANT_SHOE_ID = '11111111-1111-4111-8111-111111111111';

describe('RefundService Concurrency (5 simultaneous refunds on 1 order)', () => {
  const refundService = new RefundService(pool);
  const testCustomerId = `cust-race-${randomUUID()}`;
  let testOrderId = '';
  const testTicketIds: string[] = [];

  afterAll(async () => {
    if (testTicketIds.length > 0) {
      await pool.query('DELETE FROM outbox_events WHERE ticket_id = ANY($1::uuid[])', [
        testTicketIds,
      ]);
      await pool.query('DELETE FROM ai_audit_logs WHERE ticket_id = ANY($1::uuid[])', [
        testTicketIds,
      ]);
      await pool.query('DELETE FROM wallet_transactions WHERE ticket_id = ANY($1::uuid[])', [
        testTicketIds,
      ]);
      await pool.query('DELETE FROM tickets WHERE id = ANY($1::uuid[])', [
        testTicketIds,
      ]);
    }
    if (testOrderId) {
      await pool.query('DELETE FROM orders WHERE id = $1', [testOrderId]);
    }
    await pool.query(
      'DELETE FROM customer_wallets WHERE tenant_id = $1 AND customer_id = $2',
      [TENANT_SHOE_ID, testCustomerId],
    );
    await pool.end();
  });

  it('prevents race conditions & over-refund when 5 requests of 150k run concurrently on a 300k DELIVERED order', async () => {
    const orderRes = await pool.query<{ id: string }>(
      `INSERT INTO orders (tenant_id, order_code, customer_id, status, total_amount, refunded_amount, delivered_at)
       VALUES ($1, $2, $3, 'DELIVERED', 300000, 0, NOW())
       RETURNING id`,
      [TENANT_SHOE_ID, `ORD-RACE-${randomUUID().slice(0, 8)}`, testCustomerId],
    );
    testOrderId = orderRes.rows[0]?.id ?? '';
    expect(testOrderId).toBeTruthy();

    // Seed wallet at 0 VND
    await pool.query(
      `INSERT INTO customer_wallets (tenant_id, customer_id, balance)
       VALUES ($1, $2, 0)`,
      [TENANT_SHOE_ID, testCustomerId],
    );

    // Create 5 concurrent PROCESSING tickets each requesting 150,000 VND (<= 200k policy limit)
    for (let i = 0; i < 5; i += 1) {
      const tRes = await pool.query<{ id: string }>(
        `INSERT INTO tickets (event_id, tenant_id, customer_id, order_id, message, status, processing_started_at)
         VALUES ($1, $2, $3, $4, $5, 'PROCESSING', NOW())
         RETURNING id`,
        [
          `evt-race-${String(i)}-${randomUUID()}`,
          TENANT_SHOE_ID,
          testCustomerId,
          testOrderId,
          `Yêu cầu hoàn 150k lần ${String(i + 1)}`,
        ],
      );
      const tId = tRes.rows[0]?.id;
      if (!tId) {
        throw new Error('Failed to create test ticket');
      }
      testTicketIds.push(tId);
    }

    const results = await Promise.all(
      testTicketIds.map((ticketId) =>
        refundService.executeRefund({
          tenantId: TENANT_SHOE_ID,
          ticketId,
          orderId: testOrderId,
          customerId: testCustomerId,
          amount: 150_000,
          reason: 'Chính sách hỗ trợ lỗi nhẹ 150.000 VND',
          mode: 'auto',
          actor: 'system',
        }),
      ),
    );

    const succeeded = results.filter((r) => r.executed);
    const blocked = results.filter((r) => !r.executed);

    // Total order value is 300,000 VND -> at most 2 * 150,000 = 300,000 VND may succeed!
    expect(succeeded).toHaveLength(2);
    expect(blocked).toHaveLength(3);
    for (const b of blocked) {
      if (!b.executed) {
        expect(b.verdict).toBe('BLOCK_EXCEEDS_TOTAL');
      }
    }

    const orderCheck = await pool.query<{ refunded_amount: string }>(
      'SELECT refunded_amount FROM orders WHERE id = $1',
      [testOrderId],
    );
    expect(Number(orderCheck.rows[0]?.refunded_amount)).toBe(300_000);

    const walletCheck = await pool.query<{ balance: string }>(
      'SELECT balance FROM customer_wallets WHERE tenant_id = $1 AND customer_id = $2',
      [TENANT_SHOE_ID, testCustomerId],
    );
    expect(Number(walletCheck.rows[0]?.balance)).toBe(300_000);

    const ledgerCheck = await pool.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM wallet_transactions WHERE order_id = $1',
      [testOrderId],
    );
    expect(Number(ledgerCheck.rows[0]?.count)).toBe(2);

    const ticketStatusCheck = await pool.query<{ status: string; count: string }>(
      `SELECT status, COUNT(*)::text AS count
       FROM tickets
       WHERE id = ANY($1::uuid[])
       GROUP BY status`,
      [testTicketIds],
    );
    const countsByStatus = Object.fromEntries(
      ticketStatusCheck.rows.map((r) => [r.status, Number(r.count)]),
    );
    expect(countsByStatus.RESOLVED).toBe(2);
    expect(countsByStatus.NEEDS_HUMAN_APPROVAL).toBe(3);

    const outboxCheck = await pool.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM outbox_events WHERE ticket_id = ANY($1::uuid[])',
      [testTicketIds],
    );
    expect(Number(outboxCheck.rows[0]?.count)).toBe(2);
  });
});

