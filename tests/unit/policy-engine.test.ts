import { describe, expect, it } from 'vitest';
import {
  MAX_AUTO_REFUND_VND,
  evaluateRefundPolicy,
} from '../../src/domain/policy-engine.js';

describe('PolicyEngine.evaluateRefundPolicy', () => {
  it('allows DELIVERED order refund up to 200,000 VND within remaining order value', () => {
    const decision = evaluateRefundPolicy({
      orderStatus: 'DELIVERED',
      totalAmount: 500_000,
      refundedAmount: 0,
      requestedAmount: MAX_AUTO_REFUND_VND,
    });

    expect(decision).toEqual({
      allowed: true,
      verdict: 'ALLOW',
      reason: 'Refund satisfies all automated policy guardrails.',
      remainingRefundable: 500_000,
    });
  });

  it('blocks refund exceeding 200,000 VND cap', () => {
    const decision = evaluateRefundPolicy({
      orderStatus: 'DELIVERED',
      totalAmount: 1_000_000,
      refundedAmount: 0,
      requestedAmount: 200_001,
    });

    expect(decision.allowed).toBe(false);
    expect(decision.verdict).toBe('BLOCK_AMOUNT_LIMIT');
  });

  it.each(['PENDING', 'SHIPPING', 'CANCELLED'])(
    'blocks refund when order status is %s (not DELIVERED)',
    (status) => {
      const decision = evaluateRefundPolicy({
        orderStatus: status,
        totalAmount: 500_000,
        refundedAmount: 0,
        requestedAmount: 100_000,
      });

      expect(decision.allowed).toBe(false);
      expect(decision.verdict).toBe('BLOCK_ORDER_STATUS');
    },
  );

  it('blocks cumulative refund exceeding total_amount - refunded_amount', () => {
    const decision = evaluateRefundPolicy({
      orderStatus: 'DELIVERED',
      totalAmount: 300_000,
      refundedAmount: 200_000,
      requestedAmount: 150_000,
    });

    expect(decision.allowed).toBe(false);
    expect(decision.verdict).toBe('BLOCK_EXCEEDS_TOTAL');
    expect(decision.remainingRefundable).toBe(100_000);
  });

  it('blocks non-positive or non-integer refund amounts', () => {
    expect(
      evaluateRefundPolicy({
        orderStatus: 'DELIVERED',
        totalAmount: 300_000,
        refundedAmount: 0,
        requestedAmount: 0,
      }).verdict,
    ).toBe('BLOCK_INVALID_AMOUNT');

    expect(
      evaluateRefundPolicy({
        orderStatus: 'DELIVERED',
        totalAmount: 300_000,
        refundedAmount: 0,
        requestedAmount: 100.5,
      }).verdict,
    ).toBe('BLOCK_INVALID_AMOUNT');
  });
});

