import type { PoolClient } from 'pg';
import { logger } from '../config/logger.js';

// ── Adapter Interface ──

export interface RefundExecutionRequest {
  tenantId: string;
  ticketId: string;
  orderId: string;
  customerId: string;
  amount: number;
  reason: string;
  actor: string;
}

export interface RefundExecutionResult {
  walletTransactionId: string;
  newBalance: number;
}

export interface PaymentAdapter {
  readonly providerName: string;
  refund(
    client: PoolClient,
    request: RefundExecutionRequest,
  ): Promise<RefundExecutionResult>;
}

// ── Default Implementation: InternalWalletAdapter ──

/**
 * Zero-cost default PaymentAdapter that credits the tenant-scoped
 * `customer_wallets` row and writes a `wallet_transactions` ledger entry
 * inside the caller's active database transaction.
 */
export class InternalWalletAdapter implements PaymentAdapter {
  public readonly providerName = 'internal-wallet';
  private readonly log = logger.child({ adapter: 'InternalWalletAdapter' });

  public async refund(
    client: PoolClient,
    request: RefundExecutionRequest,
  ): Promise<RefundExecutionResult> {
    await client.query(
      `INSERT INTO customer_wallets (tenant_id, customer_id, balance)
       VALUES ($1, $2, 0)
       ON CONFLICT (tenant_id, customer_id) DO NOTHING`,
      [request.tenantId, request.customerId],
    );

    const walletRes = await client.query<{ id: string; balance: string }>(
      `SELECT id, balance
       FROM customer_wallets
       WHERE tenant_id = $1 AND customer_id = $2
       FOR UPDATE`,
      [request.tenantId, request.customerId],
    );

    const wallet = walletRes.rows[0];
    if (!wallet) {
      throw new Error(
        `Wallet missing after upsert for tenant=${request.tenantId}, customer=${request.customerId}`,
      );
    }

    const newBalance = Number(wallet.balance) + request.amount;

    await client.query(
      `UPDATE customer_wallets
       SET balance = $1, updated_at = NOW()
       WHERE id = $2 AND tenant_id = $3`,
      [newBalance, wallet.id, request.tenantId],
    );

    const idempotencyKey = `refund:${request.ticketId}`;
    const txRes = await client.query<{ id: string }>(
      `INSERT INTO wallet_transactions
         (tenant_id, wallet_id, ticket_id, order_id, type, amount, reason, idempotency_key)
       VALUES ($1, $2, $3, $4, 'REFUND_CREDIT', $5, $6, $7)
       RETURNING id`,
      [
        request.tenantId,
        wallet.id,
        request.ticketId,
        request.orderId,
        request.amount,
        request.reason,
        idempotencyKey,
      ],
    );

    const walletTransactionId = txRes.rows[0]?.id;
    if (!walletTransactionId) {
      throw new Error('Failed to insert wallet_transactions record');
    }

    this.log.info(
      {
        provider: this.providerName,
        tenantId: request.tenantId,
        ticketId: request.ticketId,
        orderId: request.orderId,
        amount: request.amount,
        newBalance,
        walletTransactionId,
      },
      'Credited internal customer wallet',
    );

    return { walletTransactionId, newBalance };
  }
}

