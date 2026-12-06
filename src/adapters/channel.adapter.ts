import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { logger } from '../config/logger.js';
import { redis as defaultRedis } from '../queue/queues.js';

// ── Adapter Interface ──

export type OutboundChannelEventType =
  | 'CUSTOMER_REPLY'
  | 'REFUND_CONFIRMED'
  | 'ESCALATED_NOTICE'
  | 'HUMAN_DECISION_NOTICE';

export interface OutboundChannelMessage {
  tenantId: string;
  ticketId: string;
  customerId: string;
  orderId: string;
  eventType: OutboundChannelEventType;
  message: string;
  refundAmount?: number;
}

export interface ChannelDispatchResult {
  externalMessageId: string;
}

export interface ChannelAdapter {
  readonly channelName: string;
  sendMessage(payload: OutboundChannelMessage): Promise<ChannelDispatchResult>;
}

export interface StoredWidgetMessage extends OutboundChannelMessage {
  externalMessageId: string;
  sentAt: string;
}

// ── Constants ──

const WIDGET_MESSAGE_TTL_SECONDS = 60 * 60 * 24 * 7;

export function buildWidgetMessagesKey(tenantId: string, ticketId: string): string {
  return `widget:messages:${tenantId}:${ticketId}`;
}

// ── Default Implementation: WebWidgetAdapter ──

/**
 * Zero-cost default ChannelAdapter that persists outbound customer messages in
 * a tenant-scoped Redis list for the simulated Customer Chat Widget.
 */
export class WebWidgetAdapter implements ChannelAdapter {
  public readonly channelName = 'web-widget';
  private readonly redisClient: Redis;
  private readonly log = logger.child({ adapter: 'WebWidgetAdapter' });

  public constructor(redisClient: Redis = defaultRedis) {
    this.redisClient = redisClient;
  }

  public async sendMessage(payload: OutboundChannelMessage): Promise<ChannelDispatchResult> {
    const externalMessageId = randomUUID();
    const record: StoredWidgetMessage = {
      ...payload,
      externalMessageId,
      sentAt: new Date().toISOString(),
    };

    const key = buildWidgetMessagesKey(payload.tenantId, payload.ticketId);
    await this.redisClient
      .multi()
      .rpush(key, JSON.stringify(record))
      .expire(key, WIDGET_MESSAGE_TTL_SECONDS)
      .exec();

    this.log.info(
      {
        channel: this.channelName,
        externalMessageId,
        tenantId: payload.tenantId,
        ticketId: payload.ticketId,
        eventType: payload.eventType,
      },
      'Dispatched message via WebWidgetAdapter',
    );

    return { externalMessageId };
  }

  public async getMessages(
    tenantId: string,
    ticketId: string,
  ): Promise<StoredWidgetMessage[]> {
    const key = buildWidgetMessagesKey(tenantId, ticketId);
    const entries = await this.redisClient.lrange(key, 0, -1);
    return entries.map((raw) => JSON.parse(raw) as StoredWidgetMessage);
  }
}

