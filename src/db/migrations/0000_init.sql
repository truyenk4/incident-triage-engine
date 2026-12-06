CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS tenants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
    slug VARCHAR(64) NOT NULL UNIQUE,
    name VARCHAR(255) NOT NULL,
    policy_version INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS policy_documents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
    tenant_id UUID NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    chunk_index INTEGER NOT NULL DEFAULT 0,
    content TEXT NOT NULL,
    embedding vector (768) NOT NULL,
    search_vector tsvector GENERATED ALWAYS AS (
        to_tsvector (
            'simple',
            coalesce(title, '') || ' ' || content
        )
    ) STORED NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_policy_documents_tenant ON policy_documents (tenant_id);

CREATE INDEX IF NOT EXISTS idx_policy_documents_embedding_hnsw ON policy_documents USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_policy_documents_search_gin ON policy_documents USING gin (search_vector);

CREATE TABLE IF NOT EXISTS semantic_cache (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
    tenant_id UUID NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
    policy_version INTEGER NOT NULL DEFAULT 1,
    query_text TEXT NOT NULL,
    embedding vector (768) NOT NULL,
    answer_text TEXT NOT NULL,
    hit_count INTEGER NOT NULL DEFAULT 0,
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_semantic_cache_tenant_version ON semantic_cache (tenant_id, policy_version);

CREATE INDEX IF NOT EXISTS idx_semantic_cache_embedding_hnsw ON semantic_cache USING hnsw (embedding vector_cosine_ops);

CREATE TABLE IF NOT EXISTS orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
    tenant_id UUID NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
    order_code VARCHAR(64) NOT NULL,
    customer_id VARCHAR(128) NOT NULL,
    status VARCHAR(32) NOT NULL CHECK (
        status IN (
            'PENDING',
            'SHIPPING',
            'DELIVERED',
            'CANCELLED'
        )
    ),
    total_amount BIGINT NOT NULL CHECK (total_amount >= 0),
    refunded_amount BIGINT NOT NULL DEFAULT 0 CHECK (
        refunded_amount >= 0
        AND refunded_amount <= total_amount
    ),
    delivered_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_tenant_order_code ON orders (tenant_id, order_code);

CREATE INDEX IF NOT EXISTS idx_orders_tenant_customer ON orders (tenant_id, customer_id);

CREATE TABLE IF NOT EXISTS order_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
    tenant_id UUID NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
    order_id UUID NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
    sku VARCHAR(64) NOT NULL,
    product_name VARCHAR(255) NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    unit_price BIGINT NOT NULL CHECK (unit_price >= 0)
);

CREATE INDEX IF NOT EXISTS idx_order_items_tenant_order ON order_items (tenant_id, order_id);

CREATE TABLE IF NOT EXISTS customer_wallets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
    tenant_id UUID NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
    customer_id VARCHAR(128) NOT NULL,
    balance BIGINT NOT NULL DEFAULT 0 CHECK (balance >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_wallets_tenant_customer ON customer_wallets (tenant_id, customer_id);

CREATE TABLE IF NOT EXISTS tickets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
    event_id VARCHAR(128) NOT NULL UNIQUE,
    tenant_id UUID NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
    customer_id VARCHAR(128) NOT NULL,
    order_id UUID NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
    message TEXT NOT NULL,
    status VARCHAR(32) NOT NULL CHECK (
        status IN (
            'PENDING',
            'PROCESSING',
            'NEEDS_HUMAN_APPROVAL',
            'RESOLVED',
            'FAILED_DLQ'
        )
    ),
    proposed_action VARCHAR(64),
    proposed_refund_amount BIGINT CHECK (
        proposed_refund_amount IS NULL
        OR proposed_refund_amount >= 0
    ),
    proposed_reason TEXT,
    resolution_note TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    processing_started_at TIMESTAMPTZ,
    resolved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tickets_tenant_status ON tickets (
    tenant_id,
    status,
    created_at DESC
);

CREATE INDEX IF NOT EXISTS idx_tickets_stuck_scan ON tickets (status, processing_started_at)
WHERE
    status = 'PROCESSING';

CREATE TABLE IF NOT EXISTS wallet_transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
    tenant_id UUID NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
    wallet_id UUID NOT NULL REFERENCES customer_wallets (id) ON DELETE RESTRICT,
    ticket_id UUID NOT NULL REFERENCES tickets (id) ON DELETE RESTRICT,
    order_id UUID NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
    type VARCHAR(32) NOT NULL CHECK (
        type IN (
            'REFUND_CREDIT',
            'DEBIT_ADJUSTMENT'
        )
    ),
    amount BIGINT NOT NULL CHECK (amount > 0),
    reason TEXT NOT NULL,
    idempotency_key VARCHAR(128) NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ai_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  ticket_id UUID NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  event_type VARCHAR(64) NOT NULL,
  model_name VARCHAR(64),
  prompt_version VARCHAR(32),
  retrieved_context JSONB NOT NULL DEFAULT '[]'::jsonb,
  tool_name VARCHAR(64),
  tool_args JSONB,
  policy_verdict VARCHAR(32) NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  actor VARCHAR(128) NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_audit_logs_tenant_created ON ai_audit_logs (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ai_audit_logs_ticket ON ai_audit_logs (ticket_id);

CREATE TABLE IF NOT EXISTS outbox_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
    tenant_id UUID NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
    ticket_id UUID NOT NULL REFERENCES tickets (id) ON DELETE CASCADE,
    event_type VARCHAR(64) NOT NULL,
    channel VARCHAR(64) NOT NULL DEFAULT 'web-widget',
    payload JSONB NOT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'PENDING' CHECK (
        status IN (
            'PENDING',
            'PROCESSED',
            'FAILED'
        )
    ),
    retry_count INTEGER NOT NULL DEFAULT 0,
    processed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox_events (status, created_at)
WHERE
    status = 'PENDING';