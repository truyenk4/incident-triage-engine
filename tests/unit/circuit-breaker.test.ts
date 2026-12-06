import { describe, expect, it, vi } from 'vitest';
import {
  CircuitBreaker,
  CircuitBreakerOpenError,
  CircuitBreakerTimeoutError,
} from '../../src/ai/circuit-breaker.js';

describe('CircuitBreaker state transitions', () => {
  it('opens after consecutive failures and recovers via HALF_OPEN after cooldown', async () => {
    let fakeNow = 1_000;
    const breaker = new CircuitBreaker({
      name: 'test-gemini',
      failureThreshold: 3,
      cooldownMs: 10_000,
      timeoutMs: 5_000,
      now: () => fakeNow,
    });

    const failingCall = vi.fn().mockRejectedValue(new Error('upstream 503'));

    for (let i = 0; i < 3; i += 1) {
      await expect(breaker.execute(failingCall)).rejects.toThrow('upstream 503');
    }
    expect(breaker.getState()).toBe('OPEN');

    const fastFailSpy = vi.fn().mockResolvedValue('should-not-run');
    await expect(breaker.execute(fastFailSpy)).rejects.toBeInstanceOf(
      CircuitBreakerOpenError,
    );
    expect(fastFailSpy).not.toHaveBeenCalled();

    fakeNow += 10_001;
    expect(breaker.getState()).toBe('HALF_OPEN');

    const successCall = vi.fn().mockResolvedValue('ok');
    await expect(breaker.execute(successCall)).resolves.toBe('ok');
    expect(breaker.getState()).toBe('CLOSED');
  });

  it('re-opens immediately if HALF_OPEN probe fails', async () => {
    let fakeNow = 0;
    const breaker = new CircuitBreaker({
      name: 'test-reopen',
      failureThreshold: 1,
      cooldownMs: 5_000,
      now: () => fakeNow,
    });

    await expect(
      breaker.execute(() => Promise.reject(new Error('fail-1'))),
    ).rejects.toThrow('fail-1');
    expect(breaker.getState()).toBe('OPEN');

    fakeNow = 5_000;
    expect(breaker.getState()).toBe('HALF_OPEN');

    await expect(
      breaker.execute(() => Promise.reject(new Error('probe-fail'))),
    ).rejects.toThrow('probe-fail');
    expect(breaker.getState()).toBe('OPEN');
  });

  it('rejects calls exceeding timeoutMs with CircuitBreakerTimeoutError', async () => {
    const breaker = new CircuitBreaker({
      name: 'test-timeout',
      failureThreshold: 5,
      timeoutMs: 30,
    });

    await expect(
      breaker.execute(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve('late'), 200);
          }),
      ),
    ).rejects.toBeInstanceOf(CircuitBreakerTimeoutError);
  });
});

