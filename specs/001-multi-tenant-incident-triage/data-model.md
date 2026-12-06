# Data Model & PostgreSQL Schema: Multi-Tenant Incident Triage & Action Engine

**Feature**: `001-multi-tenant-incident-triage` | **Date**: 2026-12-06

> **Constitution Alignment**: Implements PostgreSQL + `pgvector` (`vector(768)`), strict `tenant_id` scoping on every table and query, `ai_audit_logs` (implementing Constitution `audit_logs`), and `outbox_events` (implementing Constitution `transactional_outbox`). All monetary columns use `BIGINT` (integer VND) to eliminate floating-point rounding errors.

## 1. Entity Relationship Overview

```text
tenants (1) ──< policy_documents (N)   [vector(768) + tsvector]
tenants (1) ──< semantic_cache (N)     [vector(768) + HNSW]
tenants (1) ──< orders (N) ──< order_items (N)
tenants (1) ──< customer_wallets (N) ──< wallet_transactions (N)
tenants (1) ──< tickets (N) ──< ai_audit_logs (N)
                       │
                       └──< outbox_events (N)
```

---

## 2. Detailed Table Specifications

### 2.1 `tenants`
Stores independent storefront tenants.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Tenant identifier (`tenant_id`) |
| `slug` | `VARCHAR(64)` | `UNIQUE NOT NULL` | Human-readable identifier (e.g., `shop-giay`, `dien-tu-vn`) |
| `name` | `VARCHAR(255)` | `NOT NULL` | Display name of the store |
| `policy_version` | `INTEGER` | `NOT NULL DEFAULT 1` | Incremented on policy updates to invalidate semantic cache |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Creation timestamp |

---

### 2.2 `policy_documents`
Chunked return/refund policy clauses per tenant with 768-dim embedding and PostgreSQL full-text `tsvector`.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Policy chunk ID |
| `tenant_id` | `UUID` | `NOT NULL REFERENCES tenants(id) ON DELETE CASCADE` | Owning tenant (mandatory filter) |
| `title` | `VARCHAR(255)` | `NOT NULL` | Document / clause title |
| `chunk_index` | `INTEGER` | `NOT NULL DEFAULT 0` | Ordering index within source policy |
| `content` | `TEXT` | `NOT NULL` | Policy clause body text |
| `embedding` | `vector(768)` | `NOT NULL` | 768-dim vector from `@google/genai` (`outputDimensionality: 768`) |
| `search_vector` | `tsvector` | `GENERATED ALWAYS AS (to_tsvector('simple', coalesce(title, '') || ' ' || content)) STORED` | Full-text search vector for BM25/ts_rank_cd |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Creation timestamp |

**Indexes**:
- `CREATE INDEX idx_policy_documents_tenant ON policy_documents (tenant_id);`
- `CREATE INDEX idx_policy_documents_embedding_hnsw ON policy_documents USING hnsw (embedding vector_cosine_ops);`
- `CREATE INDEX idx_policy_documents_search_gin ON policy_documents USING gin (search_vector);`

---

### 2.3 `orders` & `order_items`
Authoritative Ground Truth for order state and total monetary amount.

#### `orders`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Order identifier (`order_id`) |
| `tenant_id` | `UUID` | `NOT NULL REFERENCES tenants(id) ON DELETE CASCADE` | Owning tenant |
| `order_code` | `VARCHAR(64)` | `NOT NULL` | Human-facing order code (e.g., `ORD-SHOE-001`) |
| `customer_id` | `VARCHAR(128)` | `NOT NULL` | Customer identifier within tenant |
| `status` | `VARCHAR(32)` | `NOT NULL CHECK (status IN ('PENDING', 'SHIPPING', 'DELIVERED', 'CANCELLED'))` | Authoritative fulfillment status |
| `total_amount` | `BIGINT` | `NOT NULL CHECK (total_amount >= 0)` | Order total in VND |
| `refunded_amount` | `BIGINT` | `NOT NULL DEFAULT 0 CHECK (refunded_amount >= 0 AND refunded_amount <= total_amount)` | Cumulative refunded amount in VND (prevents over-refund across multiple tickets) |
| `delivered_at` | `TIMESTAMPTZ` | `NULL` | Delivery completion timestamp (if `DELIVERED`) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Order creation timestamp |

**Constraints & Indexes**:
- `UNIQUE (tenant_id, order_code)`
- `CREATE INDEX idx_orders_tenant_customer ON orders (tenant_id, customer_id);`

#### `order_items`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Line item ID |
| `tenant_id` | `UUID` | `NOT NULL REFERENCES tenants(id) ON DELETE CASCADE` | Owning tenant (for strict isolation) |
| `order_id` | `UUID` | `NOT NULL REFERENCES orders(id) ON DELETE CASCADE` | Parent order |
| `sku` | `VARCHAR(64)` | `NOT NULL` | Product SKU |
| `product_name` | `VARCHAR(255)` | `NOT NULL` | Product title |
| `quantity` | `INTEGER` | `NOT NULL CHECK (quantity > 0)` | Quantity purchased |
| `unit_price` | `BIGINT` | `NOT NULL CHECK (unit_price >= 0)` | Unit price in VND |

**Indexes**:
- `CREATE INDEX idx_order_items_tenant_order ON order_items (tenant_id, order_id);`

---

### 2.4 `customer_wallets` & `wallet_transactions`
Internal zero-cost wallet ledger (`InternalWalletAdapter` backing store).

#### `customer_wallets`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Wallet ID |
| `tenant_id` | `UUID` | `NOT NULL REFERENCES tenants(id) ON DELETE CASCADE` | Owning tenant |
| `customer_id` | `VARCHAR(128)` | `NOT NULL` | Customer identifier |
| `balance` | `BIGINT` | `NOT NULL DEFAULT 0 CHECK (balance >= 0)` | Current wallet balance in VND |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Last balance mutation time |

**Constraints**:
- `UNIQUE (tenant_id, customer_id)`

#### `wallet_transactions`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Ledger entry ID |
| `tenant_id` | `UUID` | `NOT NULL REFERENCES tenants(id) ON DELETE CASCADE` | Owning tenant |
| `wallet_id` | `UUID` | `NOT NULL REFERENCES customer_wallets(id) ON DELETE RESTRICT` | Target wallet |
| `ticket_id` | `UUID` | `NOT NULL REFERENCES tickets(id) ON DELETE RESTRICT` | Originating ticket |
| `order_id` | `UUID` | `NOT NULL REFERENCES orders(id) ON DELETE RESTRICT` | Refunded order |
| `type` | `VARCHAR(32)` | `NOT NULL CHECK (type IN ('REFUND_CREDIT', 'DEBIT_ADJUSTMENT'))` | Ledger entry type |
| `amount` | `BIGINT` | `NOT NULL CHECK (amount > 0)` | Transaction amount in VND |
| `reason` | `TEXT` | `NOT NULL` | Refund justification |
| `idempotency_key` | `VARCHAR(128)` | `NOT NULL UNIQUE` | Prevents duplicate refund credit per ticket |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Ledger commit timestamp |

---

### 2.5 `tickets`
Complaint lifecycle & idempotency root record.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Ticket ID |
| `event_id` | `VARCHAR(128)` | `NOT NULL UNIQUE` | Webhook idempotency key |
| `tenant_id` | `UUID` | `NOT NULL REFERENCES tenants(id) ON DELETE CASCADE` | Owning tenant |
| `customer_id` | `VARCHAR(128)` | `NOT NULL` | Customer identifier |
| `order_id` | `UUID` | `NOT NULL REFERENCES orders(id) ON DELETE RESTRICT` | Referenced order |
| `message` | `TEXT` | `NOT NULL` | Raw customer complaint text |
| `status` | `VARCHAR(32)` | `NOT NULL CHECK (status IN ('PENDING', 'PROCESSING', 'NEEDS_HUMAN_APPROVAL', 'RESOLVED', 'FAILED_DLQ'))` | Lifecycle status |
| `proposed_action` | `VARCHAR(64)` | `NULL` | `replyCustomer` \| `issueWalletRefund` \| `escalateToHuman` |
| `proposed_refund_amount` | `BIGINT` | `NULL CHECK (proposed_refund_amount IS NULL OR proposed_refund_amount >= 0)` | Proposed refund in VND (for Ops Approve flow) |
| `proposed_reason` | `TEXT` | `NULL` | AI/policy reason or escalation note |
| `resolution_note` | `TEXT` | `NULL` | Final response sent to customer or rejection note |
| `retry_count` | `INTEGER` | `NOT NULL DEFAULT 0` | Processing attempt count (watchdog & DLQ tracking) |
| `processing_started_at` | `TIMESTAMPTZ` | `NULL` | Set when entering `PROCESSING`; scanned by 2-min watchdog (> 3 min) |
| `resolved_at` | `TIMESTAMPTZ` | `NULL` | Completion timestamp |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Intake timestamp |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Last update timestamp |

**Indexes**:
- `CREATE INDEX idx_tickets_tenant_status ON tickets (tenant_id, status, created_at DESC);`
- `CREATE INDEX idx_tickets_stuck_scan ON tickets (status, processing_started_at) WHERE status = 'PROCESSING';`

#### Ticket State Machine

```text
PENDING ──(worker claims)──> PROCESSING
   ▲                              │
   │ (watchdog reset < 3 retries) ├────(reply / auto-refund <= 200k & DELIVERED)────> RESOLVED
   │                              ├────(policy blocked / escalate / invalid order)──> NEEDS_HUMAN_APPROVAL
   └──────────────────────────────┴────(3 failures or watchdog >= 3 retries)────────> FAILED_DLQ
                                                                                         ▲
NEEDS_HUMAN_APPROVAL ──(Ops Approve / Reject)──> RESOLVED                                │
```

---

### 2.6 `ai_audit_logs`
Mandatory observability, AI telemetry, and policy decision audit log (satisfies Constitution `audit_logs`).

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Log entry ID |
| `tenant_id` | `UUID` | `NOT NULL REFERENCES tenants(id) ON DELETE CASCADE` | Owning tenant |
| `ticket_id` | `UUID` | `NOT NULL REFERENCES tickets(id) ON DELETE CASCADE` | Related ticket |
| `event_type` | `VARCHAR(64)` | `NOT NULL` | `CACHE_HIT` \| `AI_DECISION` \| `POLICY_BLOCK` \| `REFUND_EXECUTED` \| `HUMAN_APPROVED` \| `HUMAN_REJECTED` \| `DLQ_MOVED` |
| `model_name` | `VARCHAR(64)` | `NULL` | e.g., `gemini-3.8-flash` (null on cache hit / human action) |
| `prompt_version` | `VARCHAR(32)` | `NULL` | e.g., `triage-v1.0.0` |
| `retrieved_context` | `JSONB` | `NOT NULL DEFAULT '[]'` | Top 3 policy chunks (`id`, `title`, `rrfScore`) |
| `tool_name` | `VARCHAR(64)` | `NULL` | Selected tool (`replyCustomer`, `issueWalletRefund`, `escalateToHuman`) |
| `tool_args` | `JSONB` | `NULL` | Validated arguments from Gemini or human override |
| `policy_verdict` | `VARCHAR(32)` | `NOT NULL` | `ALLOW` \| `BLOCK_AMOUNT_LIMIT` \| `BLOCK_ORDER_STATUS` \| `BLOCK_EXCEEDS_TOTAL` \| `BYPASS_HUMAN_APPROVED` \| `N/A` |
| `prompt_tokens` | `INTEGER` | `NOT NULL DEFAULT 0` | Input tokens (`0` on semantic cache hit) |
| `completion_tokens` | `INTEGER` | `NOT NULL DEFAULT 0` | Output tokens |
| `total_tokens` | `INTEGER` | `NOT NULL DEFAULT 0` | Total tokens consumed |
| `latency_ms` | `INTEGER` | `NOT NULL DEFAULT 0` | End-to-end call/step duration in ms |
| `actor` | `VARCHAR(128)` | `NOT NULL DEFAULT 'system'` | `'system'`, `'semantic-cache'`, or Ops reviewer ID |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Event timestamp |

**Indexes**:
- `CREATE INDEX idx_ai_audit_logs_tenant_created ON ai_audit_logs (tenant_id, created_at DESC);`
- `CREATE INDEX idx_ai_audit_logs_ticket ON ai_audit_logs (ticket_id);`

---

### 2.7 `outbox_events`
Transactional outbox guaranteeing reliable outbound notifications via `ChannelAdapter` (satisfies Constitution `transactional_outbox`).

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Outbox message ID |
| `tenant_id` | `UUID` | `NOT NULL REFERENCES tenants(id) ON DELETE CASCADE` | Owning tenant |
| `ticket_id` | `UUID` | `NOT NULL REFERENCES tickets(id) ON DELETE CASCADE` | Related ticket |
| `event_type` | `VARCHAR(64)` | `NOT NULL` | `CUSTOMER_REPLY` \| `REFUND_CONFIRMED` \| `ESCALATED_NOTICE` \| `HUMAN_DECISION_NOTICE` |
| `channel` | `VARCHAR(64)` | `NOT NULL DEFAULT 'web-widget'` | Target channel identifier (`ChannelAdapter`) |
| `payload` | `JSONB` | `NOT NULL` | `{ customerId, orderId, message, refundAmount? }` |
| `status` | `VARCHAR(24)` | `NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PROCESSED', 'FAILED'))` | Outbox processing status |
| `retry_count` | `INTEGER` | `NOT NULL DEFAULT 0` | Outbox dispatch retry counter |
| `processed_at` | `TIMESTAMPTZ` | `NULL` | Timestamp when `ChannelAdapter.sendMessage` succeeded |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Enqueue timestamp |

**Indexes**:
- `CREATE INDEX idx_outbox_pending ON outbox_events (status, created_at) WHERE status = 'PENDING';`

---

### 2.8 `semantic_cache`
PostgreSQL-backed tenant-scoped semantic cache for general policy Q&A (keeps Redis on standard `redis:7-alpine` without RediSearch modules).

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Cache entry ID |
| `tenant_id` | `UUID` | `NOT NULL REFERENCES tenants(id) ON DELETE CASCADE` | Owning tenant (mandatory filter) |
| `policy_version` | `INTEGER` | `NOT NULL DEFAULT 1` | Matches `tenants.policy_version` to auto-invalidate stale answers |
| `query_text` | `TEXT` | `NOT NULL` | Original cached customer policy question |
| `embedding` | `vector(768)` | `NOT NULL` | 768-dim query embedding from `@google/genai` |
| `answer_text` | `TEXT` | `NOT NULL` | Cached `replyCustomer` response |
| `hit_count` | `INTEGER` | `NOT NULL DEFAULT 0` | Number of cache hits served (0 AI tokens) |
| `expires_at` | `TIMESTAMPTZ` | `NULL` | Optional cache expiration timestamp |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Creation timestamp |

**Indexes & Lookup Contract**:
- `CREATE INDEX idx_semantic_cache_tenant_version ON semantic_cache (tenant_id, policy_version);`
- `CREATE INDEX idx_semantic_cache_embedding_hnsw ON semantic_cache USING hnsw (embedding vector_cosine_ops);`
- Lookup MUST filter `WHERE tenant_id = $1 AND policy_version = $2 AND (expires_at IS NULL OR expires_at > NOW())` and hit only when cosine similarity `1 - (embedding <=> $queryVector) > 0.92`.

---

## 3. Concurrency & Transaction Guarantees

1. **Webhook Idempotency (`api-server`)**:
   - Fast-path check in Redis: `SET idem:webhook:{event_id} "1" NX EX 86400`.
   - If Redis returns `null` (already seen) OR PostgreSQL `INSERT INTO tickets ... ON CONFLICT (event_id) DO NOTHING` returns 0 rows, `api-server` returns `200 OK` immediately with `{ status: "duplicate", event_id }` without pushing a BullMQ job.
2. **Refund Atomic Transaction (`RefundService` in `worker-server` & Ops Approve)**:
   - Executed inside `SERIALIZABLE` isolation level with an automatic retry loop (up to 3 retries with short jittered backoff) on PostgreSQL serialization failure SQLSTATE `40001`, combined with explicit `SELECT ... FOR UPDATE` in deterministic lock order (`orders` -> `customer_wallets` -> `tickets`, all scoped by `tenant_id`).
   - Within the single transaction:
     1. Re-verify `tickets.status` is eligible (`PROCESSING` or `NEEDS_HUMAN_APPROVAL`) and remaining refundable balance `orders.total_amount - orders.refunded_amount >= amount`.
     2. Increment `orders.refunded_amount = refunded_amount + amount`.
     3. Credit `customer_wallets.balance = balance + amount`.
     4. Insert `wallet_transactions` (`idempotency_key = 'refund:' + ticket_id`).
     5. Update `tickets` (`status = 'RESOLVED'`, `resolved_at = NOW()`).
     6. Insert `ai_audit_logs` (`REFUND_EXECUTED` / `HUMAN_APPROVED`).
     7. Insert `outbox_events` (`REFUND_CONFIRMED`).
3. **Outbox Processor (`worker-server`)**:
   - Polls `SELECT * FROM outbox_events WHERE status = 'PENDING' ORDER BY created_at ASC LIMIT 20 FOR UPDATE SKIP LOCKED`, dispatches via `ChannelAdapter.sendMessage()`, and marks `status = 'PROCESSED'` (setting `processed_at = NOW()`) atomically. On transient failure, increments `retry_count` (marking `FAILED` if max retries exceeded).

