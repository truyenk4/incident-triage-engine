export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitBreakerOptions {
  name: string;
  failureThreshold?: number;
  cooldownMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

export class CircuitBreakerOpenError extends Error {
  public readonly breakerName: string;

  public constructor(breakerName: string) {
    super(`Circuit breaker "${breakerName}" is OPEN; failing fast`);
    this.name = 'CircuitBreakerOpenError';
    this.breakerName = breakerName;
  }
}

export class CircuitBreakerTimeoutError extends Error {
  public constructor(breakerName: string, timeoutMs: number) {
    super(`Circuit breaker "${breakerName}" timed out after ${String(timeoutMs)}ms`);
    this.name = 'CircuitBreakerTimeoutError';
  }
}

// ── State Machine ──

/**
 * Protects external AI calls (`@google/genai`) with deterministic CLOSED/OPEN/HALF_OPEN
 * state transitions and per-call execution timeout.
 */
export class CircuitBreaker {
  private readonly name: string;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  private state: CircuitState = 'CLOSED';
  private consecutiveFailures = 0;
  private openedAt = 0;
  private halfOpenProbeInFlight = false;

  public constructor(options: CircuitBreakerOptions) {
    this.name = options.name;
    this.failureThreshold = options.failureThreshold ?? 5;
    this.cooldownMs = options.cooldownMs ?? 30_000;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.now = options.now ?? (() => Date.now());
  }

  public getState(): CircuitState {
    if (
      this.state === 'OPEN' &&
      this.now() - this.openedAt >= this.cooldownMs
    ) {
      return 'HALF_OPEN';
    }
    return this.state;
  }

  public async execute<T>(fn: () => Promise<T>): Promise<T> {
    const current = this.getState();

    if (current === 'OPEN') {
      throw new CircuitBreakerOpenError(this.name);
    }

    if (current === 'HALF_OPEN') {
      if (this.halfOpenProbeInFlight) {
        throw new CircuitBreakerOpenError(this.name);
      }
      this.state = 'HALF_OPEN';
      this.halfOpenProbeInFlight = true;
    }

    try {
      const result = await this.withTimeout(fn);
      this.onSuccess();
      return result;
    } catch (err) {
      this.onFailure();
      throw err;
    } finally {
      if (this.state === 'HALF_OPEN' || this.halfOpenProbeInFlight) {
        this.halfOpenProbeInFlight = false;
      }
    }
  }

  private async withTimeout<T>(fn: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        fn(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new CircuitBreakerTimeoutError(this.name, this.timeoutMs));
          }, this.timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private onSuccess(): void {
    this.state = 'CLOSED';
    this.consecutiveFailures = 0;
    this.openedAt = 0;
  }

  private onFailure(): void {
    if (this.state === 'HALF_OPEN') {
      this.state = 'OPEN';
      this.openedAt = this.now();
      this.consecutiveFailures = this.failureThreshold;
      return;
    }

    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'OPEN';
      this.openedAt = this.now();
    }
  }
}

