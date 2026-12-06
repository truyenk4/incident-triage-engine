import { sql, type SQL } from 'drizzle-orm';
import {
  bigint,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
  vector,
} from 'drizzle-orm/pg-core';

// ── Custom Types ──

const tsvector = customType<{ data: string }>({
  dataType() {
    return 'tsvector';
  },
});

// ── Core Tenant & Knowledge Base Tables ──

export const tenants = pgTable('tenants', {
  id: uuid('id').defaultRandom().primaryKey(),
  slug: varchar('slug', { length: 64 }).notNull().unique(),
  name: varchar('name', { length: 255 }).notNull(),
  policyVersion: integer('policy_version').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const policyDocuments = pgTable(
  'policy_documents',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    title: varchar('title', { length: 255 }).notNull(),
    chunkIndex: integer('chunk_index').notNull().default(0),
    content: text('content').notNull(),
    embedding: vector('embedding', { dimensions: 768 }).notNull(),
    searchVector: tsvector('search_vector')
      .notNull()
      .generatedAlwaysAs(
        (): SQL =>
          sql`to_tsvector('simple', coalesce(${policyDocuments.title}, '') || ' ' || ${policyDocuments.content})`,
      ),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_policy_documents_tenant').on(table.tenantId),
    index('idx_policy_documents_embedding_hnsw').using(
      'hnsw',
      table.embedding.op('vector_cosine_ops'),
    ),
    index('idx_policy_documents_search_gin').using('gin', table.searchVector),
  ],
);

export const semanticCache = pgTable(
  'semantic_cache',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    policyVersion: integer('policy_version').notNull().default(1),
    queryText: text('query_text').notNull(),
    embedding: vector('embedding', { dimensions: 768 }).notNull(),
    answerText: text('answer_text').notNull(),
    hitCount: integer('hit_count').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_semantic_cache_tenant_version').on(table.tenantId, table.policyVersion),
    index('idx_semantic_cache_embedding_hnsw').using(
      'hnsw',
      table.embedding.op('vector_cosine_ops'),
    ),
  ],
);

// ── Commerce Ground Truth & Internal Wallet Tables ──

export const orders = pgTable(
  'orders',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    orderCode: varchar('order_code', { length: 64 }).notNull(),
    customerId: varchar('customer_id', { length: 128 }).notNull(),
    status: varchar('status', { length: 32 }).notNull(),
    totalAmount: bigint('total_amount', { mode: 'number' }).notNull(),
    refundedAmount: bigint('refunded_amount', { mode: 'number' }).notNull().default(0),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_orders_tenant_order_code').on(table.tenantId, table.orderCode),
    index('idx_orders_tenant_customer').on(table.tenantId, table.customerId),
    check(
      'chk_orders_status',
      sql`${table.status} IN ('PENDING', 'SHIPPING', 'DELIVERED', 'CANCELLED')`,
    ),
    check('chk_orders_total_amount', sql`${table.totalAmount} >= 0`),
    check(
      'chk_orders_refunded_amount',
      sql`${table.refundedAmount} >= 0 AND ${table.refundedAmount} <= ${table.totalAmount}`,
    ),
  ],
);

export const orderItems = pgTable(
  'order_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    sku: varchar('sku', { length: 64 }).notNull(),
    productName: varchar('product_name', { length: 255 }).notNull(),
    quantity: integer('quantity').notNull(),
    unitPrice: bigint('unit_price', { mode: 'number' }).notNull(),
  },
  (table) => [
    index('idx_order_items_tenant_order').on(table.tenantId, table.orderId),
    check('chk_order_items_quantity', sql`${table.quantity} > 0`),
    check('chk_order_items_unit_price', sql`${table.unitPrice} >= 0`),
  ],
);

export const customerWallets = pgTable(
  'customer_wallets',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    customerId: varchar('customer_id', { length: 128 }).notNull(),
    balance: bigint('balance', { mode: 'number' }).notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_customer_wallets_tenant_customer').on(
      table.tenantId,
      table.customerId,
    ),
    check('chk_customer_wallets_balance', sql`${table.balance} >= 0`),
  ],
);

// ── Ticket Lifecycle, Ledger, Audit & Outbox Tables ──

export const tickets = pgTable(
  'tickets',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    eventId: varchar('event_id', { length: 128 }).notNull().unique(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    customerId: varchar('customer_id', { length: 128 }).notNull(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'restrict' }),
    message: text('message').notNull(),
    status: varchar('status', { length: 32 }).notNull(),
    proposedAction: varchar('proposed_action', { length: 64 }),
    proposedRefundAmount: bigint('proposed_refund_amount', { mode: 'number' }),
    proposedReason: text('proposed_reason'),
    resolutionNote: text('resolution_note'),
    retryCount: integer('retry_count').notNull().default(0),
    processingStartedAt: timestamp('processing_started_at', { withTimezone: true }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_tickets_tenant_status').on(
      table.tenantId,
      table.status,
      table.createdAt,
    ),
    index('idx_tickets_stuck_scan')
      .on(table.status, table.processingStartedAt)
      .where(sql`${table.status} = 'PROCESSING'`),
    check(
      'chk_tickets_status',
      sql`${table.status} IN ('PENDING', 'PROCESSING', 'NEEDS_HUMAN_APPROVAL', 'RESOLVED', 'FAILED_DLQ')`,
    ),
    check(
      'chk_tickets_proposed_refund_amount',
      sql`${table.proposedRefundAmount} IS NULL OR ${table.proposedRefundAmount} >= 0`,
    ),
  ],
);

export const walletTransactions = pgTable(
  'wallet_transactions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    walletId: uuid('wallet_id')
      .notNull()
      .references(() => customerWallets.id, { onDelete: 'restrict' }),
    ticketId: uuid('ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'restrict' }),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'restrict' }),
    type: varchar('type', { length: 32 }).notNull(),
    amount: bigint('amount', { mode: 'number' }).notNull(),
    reason: text('reason').notNull(),
    idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull().unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'chk_wallet_transactions_type',
      sql`${table.type} IN ('REFUND_CREDIT', 'DEBIT_ADJUSTMENT')`,
    ),
    check('chk_wallet_transactions_amount', sql`${table.amount} > 0`),
  ],
);

export const aiAuditLogs = pgTable(
  'ai_audit_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    ticketId: uuid('ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    eventType: varchar('event_type', { length: 64 }).notNull(),
    modelName: varchar('model_name', { length: 64 }),
    promptVersion: varchar('prompt_version', { length: 32 }),
    retrievedContext: jsonb('retrieved_context').notNull().default([]),
    toolName: varchar('tool_name', { length: 64 }),
    toolArgs: jsonb('tool_args'),
    policyVerdict: varchar('policy_verdict', { length: 32 }).notNull(),
    promptTokens: integer('prompt_tokens').notNull().default(0),
    completionTokens: integer('completion_tokens').notNull().default(0),
    totalTokens: integer('total_tokens').notNull().default(0),
    latencyMs: integer('latency_ms').notNull().default(0),
    actor: varchar('actor', { length: 128 }).notNull().default('system'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_ai_audit_logs_tenant_created').on(table.tenantId, table.createdAt),
    index('idx_ai_audit_logs_ticket').on(table.ticketId),
  ],
);

export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    ticketId: uuid('ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    eventType: varchar('event_type', { length: 64 }).notNull(),
    channel: varchar('channel', { length: 64 }).notNull().default('web-widget'),
    payload: jsonb('payload').notNull(),
    status: varchar('status', { length: 24 }).notNull().default('PENDING'),
    retryCount: integer('retry_count').notNull().default(0),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_outbox_pending')
      .on(table.status, table.createdAt)
      .where(sql`${table.status} = 'PENDING'`),
    check(
      'chk_outbox_events_status',
      sql`${table.status} IN ('PENDING', 'PROCESSED', 'FAILED')`,
    ),
  ],
);

