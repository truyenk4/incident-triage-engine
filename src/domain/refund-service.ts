import type { Pool } from 'pg';
import {
  InternalWalletAdapter,
  type PaymentAdapter,
} from '../adapters/payment.adapter.js';
import { logger } from '../config/logger.js';
import { pool as defaultPool } from '../db/client.js';
import { evaluateRefundPolicy, type PolicyVerdict } from './policy-engine.js';

// ── Types ──

export interface AuditTelemetry {
  modelName?: string | null;
  promptVersion?: string | null;
  retrievedContext?: unknown;
  toolName?: string | null;
  toolArgs?: unknown;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  latencyMs?: number;
}

export interface ExecuteRefundParams {
  tenantId: string;
  ticketId: string;
  orderId: string;
  customerId: string;
  amount: number;
  reason: string;
  mode: 'auto' | 'human-approved';
  actor: string;
  telemetry?: AuditTelemetry;
}

export type RefundServiceResult =
  | {
    executed: true;
    verdict: 'ALLOW' | 'BYPASS_HUMAN_APPROVED';
    walletTransactionId: string;
    newBalance: number;
    remainingRefundable: number;
  }
  | {
    executed: false;
    verdict: PolicyVerdict | 'INVALID_TICKET_STATE' | 'ORDER_NOT_FOUND';
    reason: string;
  };

// ── Service Implementation ──

/**
 * Executes refund mutations inside a `READ COMMITTED` PostgreSQL transaction
 * with explicit `SELECT ... FOR UPDATE` row locks on `orders`, `tickets`, and
 * `customer_wallets` to prevent concurrent double/over-refunds.
 */
export class RefundService {
  private readonly dbPool: Pool;
  private readonly paymentAdapter: PaymentAdapter;
  private readonly log = logger.child({ service: 'RefundService' });

  public constructor(
    dbPool: Pool = defaultPool,
    paymentAdapter: PaymentAdapter = new InternalWalletAdapter(),
  ) {
    this.dbPool = dbPool;
    this.paymentAdapter = paymentAdapter;
  }

  public async executeRefund(params: ExecuteRefundParams): Promise<RefundServiceResult> {
    const client = await this.dbPool.connect();

    try {
      await client.query('BEGIN');
      await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');

      const orderRes = await client.query<{
        id: string;
        status: string;
        total_amount: string;
        refunded_amount: string;
      }>(
        `SELECT id, status, total_amount, refunded_amount
         FROM orders
         WHERE id = $1 AND tenant_id = $2
         FOR UPDATE`,
        [params.orderId, params.tenantId],
      );

      const order = orderRes.rows[0];
      if (!order) {
        await client.query('ROLLBACK');
        return {
          executed: false,
          verdict: 'ORDER_NOT_FOUND',
          reason: 'Order not found for tenant',
        };
      }

      const ticketRes = await client.query<{ id: string; status: string }>(
        `SELECT id, status
         FROM tickets
         WHERE id = $1 AND tenant_id = $2
         FOR UPDATE`,
        [params.ticketId, params.tenantId],
      );

      const ticket = ticketRes.rows[0];
      const expectedStatus =
        params.mode === 'auto' ? 'PROCESSING' : 'NEEDS_HUMAN_APPROVAL';

      if (!ticket || ticket.status !== expectedStatus) {
        await client.query('ROLLBACK');
        return {
          executed: false,
          verdict: 'INVALID_TICKET_STATE',
          reason: `Ticket state (${ticket?.status ?? 'MISSING'}) is not eligible for ${params.mode} refund`,
        };
      }

      const totalAmount = Number(order.total_amount);
      const refundedAmount = Number(order.refunded_amount);
      const remaining = totalAmount - refundedAmount;

      if (params.mode === 'auto') {
        const decision = evaluateRefundPolicy({
          orderStatus: order.status,
          totalAmount,
          refundedAmount,
          requestedAmount: params.amount,
        });

        if (!decision.allowed) {
          await client.query(
            `UPDATE tickets
             SET status = 'NEEDS_HUMAN_APPROVAL',
                 proposed_action = 'issueWalletRefund',
                 proposed_refund_amount = $1,
                 proposed_reason = $2,
                 updated_at = NOW()
             WHERE id = $3 AND tenant_id = $4`,
            [params.amount, decision.reason, params.ticketId, params.tenantId],
          );

          await this.insertAuditLog(client, params, 'POLICY_BLOCK', decision.verdict);
          await client.query('COMMIT');

          this.log.warn(
            {
              tenantId: params.tenantId,
              ticketId: params.ticketId,
              orderId: params.orderId,
              verdict: decision.verdict,
              requestedAmount: params.amount,
              remaining,
            },
            'Automated refund blocked by PolicyEngine; escalated to NEEDS_HUMAN_APPROVAL',
          );

          return {
            executed: false,
            verdict: decision.verdict,
            reason: decision.reason,
          };
        }
      } else if (
        !Number.isInteger(params.amount) ||
        params.amount <= 0 ||
        remaining < params.amount
      ) {
        await client.query('ROLLBACK');
        return {
          executed: false,
          verdict: remaining < params.amount ? 'BLOCK_EXCEEDS_TOTAL' : 'BLOCK_INVALID_AMOUNT',
          reason: `Requested refund (${String(params.amount)} VND) exceeds remaining refundable order value (${String(remaining)} VND).`,
        };
      }

      await client.query(
        `UPDATE orders
         SET refunded_amount = refunded_amount + $1
         WHERE id = $2 AND tenant_id = $3`,
        [params.amount, params.orderId, params.tenantId],
      );

      const paymentResult = await this.paymentAdapter.refund(client, {
        tenantId: params.tenantId,
        ticketId: params.ticketId,
        orderId: params.orderId,
        customerId: params.customerId,
        amount: params.amount,
        reason: params.reason,
        actor: params.actor,
      });

      const confirmationMessage = `Hoàn tiền thành công ${params.amount.toLocaleString('vi-VN')} VND vào ví nội bộ. Lý do: ${params.reason}`;

      await client.query(
        `UPDATE tickets
         SET status = 'RESOLVED',
             proposed_action = 'issueWalletRefund',
             proposed_refund_amount = $1,
             proposed_reason = $2,
             resolution_note = $3,
             resolved_at = NOW(),
             updated_at = NOW()
         WHERE id = $4 AND tenant_id = $5`,
        [
          params.amount,
          params.reason,
          confirmationMessage,
          params.ticketId,
          params.tenantId,
        ],
      );

      const eventType =
        params.mode === 'auto' ? 'REFUND_EXECUTED' : 'HUMAN_APPROVED';
      const policyVerdict =
        params.mode === 'auto' ? 'ALLOW' : 'BYPASS_HUMAN_APPROVED';

      await this.insertAuditLog(client, params, eventType, policyVerdict);

      await client.query(
        `INSERT INTO outbox_events (tenant_id, ticket_id, event_type, channel, payload, status)
         VALUES ($1, $2, 'REFUND_CONFIRMED', 'web-widget', $3::jsonb, 'PENDING')`,
        [
          params.tenantId,
          params.ticketId,
          JSON.stringify({
            customerId: params.customerId,
            orderId: params.orderId,
            message: confirmationMessage,
            refundAmount: params.amount,
            newBalance: paymentResult.newBalance,
          }),
        ],
      );

      await client.query('COMMIT');

      return {
        executed: true,
        verdict: policyVerdict,
        walletTransactionId: paymentResult.walletTransactionId,
        newBalance: paymentResult.newBalance,
        remainingRefundable: remaining - params.amount,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  private async insertAuditLog(
    client: import('pg').PoolClient,
    params: ExecuteRefundParams,
    eventType: string,
    policyVerdict: string,
  ): Promise<void> {
    const telemetry = params.telemetry;
    await client.query(
      `INSERT INTO ai_audit_logs (
         tenant_id, ticket_id, event_type, model_name, prompt_version,
         retrieved_context, tool_name, tool_args, policy_verdict,
         prompt_tokens, completion_tokens, total_tokens, latency_ms, actor
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9, $10, $11, $12, $13, $14)`,
      [
        params.tenantId,
        params.ticketId,
        eventType,
        telemetry?.modelName ?? null,
        telemetry?.promptVersion ?? null,
        JSON.stringify(telemetry?.retrievedContext ?? []),
        telemetry?.toolName ?? 'issueWalletRefund',
        JSON.stringify(
          telemetry?.toolArgs ?? {
            orderId: params.orderId,
            amount: params.amount,
            reason: params.reason,
          },
        ),
        policyVerdict,
        telemetry?.promptTokens ?? 0,
        telemetry?.completionTokens ?? 0,
        telemetry?.totalTokens ?? 0,
        telemetry?.latencyMs ?? 0,
        params.actor,
      ],
    );
  }
}

