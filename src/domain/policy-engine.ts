export const MAX_AUTO_REFUND_VND = 200_000;

// ── Types ──

export type PolicyVerdict =
  | 'ALLOW'
  | 'BLOCK_INVALID_AMOUNT'
  | 'BLOCK_ORDER_STATUS'
  | 'BLOCK_AMOUNT_LIMIT'
  | 'BLOCK_EXCEEDS_TOTAL';

export interface RefundPolicyInput {
  orderStatus: string;
  totalAmount: number;
  refundedAmount: number;
  requestedAmount: number;
}

export interface RefundPolicyDecision {
  allowed: boolean;
  verdict: PolicyVerdict;
  reason: string;
  remainingRefundable: number;
}

// ── Hardcoded Backend Guardrails ──

/**
 * Deterministic Backend Policy Engine enforcing Constitution Principle IV:
 * blocks automated refunds unless amount <= 200,000 VND, order status is DELIVERED,
 * and remaining refundable order value covers the requested amount.
 */
export function evaluateRefundPolicy(input: RefundPolicyInput): RefundPolicyDecision {
  const remainingRefundable = Math.max(0, input.totalAmount - input.refundedAmount);

  if (!Number.isInteger(input.requestedAmount) || input.requestedAmount <= 0) {
    return {
      allowed: false,
      verdict: 'BLOCK_INVALID_AMOUNT',
      reason: `Requested refund amount (${String(input.requestedAmount)}) must be a positive integer in VND.`,
      remainingRefundable,
    };
  }

  if (input.orderStatus !== 'DELIVERED') {
    return {
      allowed: false,
      verdict: 'BLOCK_ORDER_STATUS',
      reason: `Order status is ${input.orderStatus}; automated refunds require DELIVERED status.`,
      remainingRefundable,
    };
  }

  if (input.requestedAmount > MAX_AUTO_REFUND_VND) {
    return {
      allowed: false,
      verdict: 'BLOCK_AMOUNT_LIMIT',
      reason: `Requested refund (${String(input.requestedAmount)} VND) exceeds automated limit of ${String(MAX_AUTO_REFUND_VND)} VND.`,
      remainingRefundable,
    };
  }

  if (remainingRefundable < input.requestedAmount) {
    return {
      allowed: false,
      verdict: 'BLOCK_EXCEEDS_TOTAL',
      reason: `Requested refund (${String(input.requestedAmount)} VND) exceeds remaining refundable order value (${String(remainingRefundable)} VND).`,
      remainingRefundable,
    };
  }

  return {
    allowed: true,
    verdict: 'ALLOW',
    reason: 'Refund satisfies all automated policy guardrails.',
    remainingRefundable,
  };
}

