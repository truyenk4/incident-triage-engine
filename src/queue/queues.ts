import { Queue, type ConnectionOptions } from 'bullmq';
import { Redis } from 'ioredis';
import { env } from '../config/env.js';

// ── Constants ──

export const TICKET_TRIAGE_QUEUE = 'ticket-triage';
export const TICKET_TRIAGE_DLQ = 'ticket-triage-dlq';

// ── Job Payload Contracts ──

export interface TicketTriageJobPayload {
  ticketId: string;
  eventId: string;
  tenantId: string;
  customerId: string;
  orderId: string;
}

export interface TicketDlqPayload extends TicketTriageJobPayload {
  failedReason: string;
  attemptsMade: number;
  failedAt: string;
  source: 'worker-exhausted' | 'stuck-watchdog';
}

// ── Redis & BullMQ Connection Helpers ──

/**
 * Parses REDIS_URL into BullMQ ConnectionOptions with `maxRetriesPerRequest: null`
 * required for blocking worker commands without colliding with ioredis type versions.
 */
export function buildBullMqConnectionOptions(redisUrl = env.REDIS_URL): ConnectionOptions {
  const parsed = new URL(redisUrl);
  const options: ConnectionOptions = {
    host: parsed.hostname || 'localhost',
    port: parsed.port ? Number(parsed.port) : 6379,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  };
  if (parsed.username) {
    options.username = decodeURIComponent(parsed.username);
  }
  if (parsed.password) {
    options.password = decodeURIComponent(parsed.password);
  }
  const dbMatch = /^\/(\d+)$/.exec(parsed.pathname);
  if (dbMatch?.[1]) {
    options.db = Number(dbMatch[1]);
  }
  if (parsed.protocol === 'rediss:') {
    options.tls = {};
  }
  return options;
}

export const redis = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
  ...(env.REDIS_URL.startsWith('rediss://') ? { tls: {} } : {}),
});

const bullMqConnection = buildBullMqConnectionOptions();

export const ticketTriageQueue = new Queue<TicketTriageJobPayload>(TICKET_TRIAGE_QUEUE, {
  connection: bullMqConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 2000,
    },
    removeOnComplete: { count: 500 },
    removeOnFail: false,
  },
});

export const ticketTriageDlq = new Queue<TicketDlqPayload>(TICKET_TRIAGE_DLQ, {
  connection: bullMqConnection,
  defaultJobOptions: {
    removeOnComplete: false,
    removeOnFail: false,
  },
});

export async function closeQueueResources(): Promise<void> {
  await Promise.all([
    ticketTriageQueue.close(),
    ticketTriageDlq.close(),
    redis.quit(),
  ]);
}

