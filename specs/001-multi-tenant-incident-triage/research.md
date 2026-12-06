# Phase 0 Research: Multi-Tenant Incident Triage & Action Engine

**Feature**: `001-multi-tenant-incident-triage` | **Date**: 2026-12-06

## 1. HTTP Framework (`api-server`)

- **Decision**: **Fastify 5** with `fastify-type-provider-zod` and built-in **Pino** logger.
- **Rationale**: Fastify provides sub-5ms routing overhead and native Pino JSON logging, aligning with the `< 50 ms` webhook acceptance SLA (SC-001) and Constitution Principle V (Pino JSON logging, no `console.log`). `fastify-type-provider-zod` enforces Zod request/response validation declaratively at the edge.
- **Alternatives considered**:
  - *Express 5*: Requires extra middleware wiring for async error boundaries, Pino (`pino-http`), and Zod request typing; higher per-request overhead.

## 2. ORM & PostgreSQL `pgvector` / `tsvector` Integration

- **Decision**: **Drizzle ORM** (`drizzle-orm/node-postgres` + `pg`) paired with SQL migrations managed by `drizzle-kit` (plus raw SQL migration snippets for `CREATE EXTENSION vector`, `GIN`/`HNSW` indexes, and `tsvector` generated column/trigger).
- **Rationale**: Drizzle natively models `vector('embedding', { dimensions: 768 })`, supports custom `tsvector` types, provides clean `db.transaction(..., { isolationLevel: 'serializable' })` semantics, and executes strongly-typed raw SQL for Hybrid Search Reciprocal Rank Fusion (RRF) without Prisma's `Unsupported("vector")` workarounds or extra Rust query-engine overhead in slim Docker containers.
- **Alternatives considered**:
  - *Prisma ORM*: Requires `$queryRaw` for all `pgvector` and `tsvector` reads/writes anyway and adds query-engine binary weight inside Docker images.

## 3. Hybrid Search (pgvector + BM25/tsvector via RRF) & Tenant Isolation

- **Decision**: Single PostgreSQL query using CTEs (`semantic_ranked` via cosine distance `<=>` and `keyword_ranked` via `ts_rank_cd` on `search_vector @@ websearch_to_tsquery('simple', $query)`), merged with Reciprocal Rank Fusion `score = 1 / (60 + sem_rank) + 1 / (60 + kw_rank)`, filtered by `WHERE tenant_id = $tenantId` in **both** CTEs before fusion.
- **Rationale**:
  - Filtering `tenant_id` inside each CTE guarantees zero cross-tenant leakage even in top-K pre-selection and enables PostgreSQL partial/composite indexing (`HNSW` on `embedding` + `GIN` on `search_vector` scoped with `tenant_id`).
  - Using PostgreSQL `'simple'` text search config (plus optional unaccent normalization) handles Vietnamese + English SKU/policy terms reliably without external search engines (Zero Paid External Services).
- **Alternatives considered**:
  - *Separate Elasticsearch/Qdrant*: Violates Constitution Principle I (fixed stack: PostgreSQL + `pgvector`) and Principle V (lean single `docker-compose up`).

## 4. Semantic Cache in PostgreSQL (`pgvector` + HNSW, > 0.92 Cosine Similarity)

- **Decision**: Store tenant-scoped semantic cache entries directly in PostgreSQL table `semantic_cache` (`tenant_id`, `policy_version`, `query_text`, `embedding vector(768)`, `answer_text`, `hit_count`, `expires_at`) indexed by an HNSW cosine index (`vector_cosine_ops`) and composite `(tenant_id, policy_version)` index. On worker Step 1, query `semantic_cache` filtered by `tenant_id` and `policy_version` for non-expired entries with `1 - (embedding <=> $queryVector) > 0.92`; on hit, return immediately (`token_usage = 0`) and increment `hit_count`.
- **Rationale**: Standard Redis 7 (`redis:7-alpine`) does not bundle RediSearch vector indexing, and storing vectors in PostgreSQL `pgvector` reuses the already-required `pgvector` HNSW engine, scales across multiple worker replicas without loading full vector sets into Node.js memory, and keeps the Redis container completely lightweight (`redis:7-alpine` only for BullMQ, idempotency keys, and simulated widget messages).
- **Alternatives considered**:
  - *Redis Stack (`redis/redis-stack-server`)*: Heavier image and deviates from lightweight standard Redis 7.
  - *In-memory Node.js cosine scan over Redis JSON*: Bounded per tenant and duplicates vector search outside `pgvector`.

## 5. Gemini API (`@google/genai`), Structured Tool Calling, & Circuit Breaker

- **Decision**: Use the official `@google/genai` SDK:
  - Embeddings: `ai.models.embedContent({ model: 'gemini-embedding-001', contents: text, config: { outputDimensionality: 768 } })` so vectors match `vector(768)` in `policy_documents` and `semantic_cache`.
  - Triage Agent: `ai.models.generateContent({ model: 'gemini-3.8-flash', contents, config: { systemInstruction, tools: [{ functionDeclarations: [replyCustomerDecl, issueWalletRefundDecl, escalateToHumanDecl] }], toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.ANY } } } })` — forcing the model to select exactly one of the 3 declared tools, then validating the extracted tool call arguments with **Zod**.
  - Circuit Breaker: Dedicated lightweight TypeScript Circuit Breaker (`CLOSED` / `OPEN` / `HALF_OPEN`, threshold = 5 consecutive failures or >50% failure over window, cooldown = 30s, per-call timeout = 15s). When `OPEN`, fail fast so BullMQ retries or escalates safely without hanging workers.
  - Telemetry: Capture `response.usageMetadata` (`promptTokenCount`, `candidatesTokenCount`, `totalTokenCount`), measured `latencyMs`, `promptVersion`, and `retrievedContext` (top 3 policy chunk IDs + scores) into `ai_audit_logs`.
- **Rationale**: Verified directly against `@google/genai` JavaScript SDK documentation; `FunctionCallingConfigMode.ANY` guarantees a structured tool call instead of free-form prose, while backend Zod + Policy Engine validate all arguments against DB Ground Truth.
- **Alternatives considered**:
  - *`responseJsonSchema` without Function Calling*: Meets structured output, but the spec explicitly requires 3 Function Calling tools (`replyCustomer`, `issueWalletRefund`, `escalateToHuman`). `FunctionCallingConfigMode.ANY` gives both deterministic schema and native tool semantics.

## 6. Process Split (`api-server` vs `worker-server`), BullMQ Resilience, & Outbox

- **Decision**: Single TypeScript monorepo/package (`src/`) with two independent entrypoints and Docker services:
  - `src/api/server.ts` (`api-server`): Fastify HTTP server handling webhook intake (`POST /api/v1/webhooks/tickets`), Portal/Ops read & approve/reject endpoints, Zod validation, Redis + DB idempotency check, `PENDING` ticket persistence, and `ticket-triage` BullMQ enqueue (`< 50 ms`). Never calls `@google/genai` or processes jobs.
  - `src/worker/runner.ts` (`worker-server`): Runs (a) BullMQ `Worker` for `ticket-triage` (`attempts: 3`, `backoff: { type: 'exponential', delay: 2000 }`, moves exhausted jobs to `ticket-triage-dlq`), (b) Outbox Processor poller (every 2s, `FOR UPDATE SKIP LOCKED`, dispatches via `ChannelAdapter`), and (c) Stuck-Ticket Watchdog Cron (every 2 minutes via `bullmq` repeatable job or `setInterval` sweep) scanning `tickets WHERE status = 'PROCESSING' AND processing_started_at < NOW() - INTERVAL '3 minutes'` to reset to `PENDING` (if retries remain) or transition to DLQ/failed state.
- **Rationale**: Satisfies strict process isolation required by the prompt while sharing domain types, Drizzle schema, adapters, and Pino logger cleanly in one strict-TypeScript repository.
- **Alternatives considered**:
  - *Separate npm workspaces packages*: Adds build/linking boilerplate (violating YAGNI/simplicity for a single-repo service) when two entrypoint scripts (`dist/api/server.js`, `dist/worker/runner.js`) already enforce process boundaries cleanly.

## 7. Frontend Portal Architecture

- **Decision**: Minimalist React + TypeScript + Vite SPA in `web/` (built and served via Nginx in `web-portal` container on `docker-compose up`, proxying `/api/*` to `api-server`), containing:
  - Page 1 (`ChatWidgetPage`): Simulated Customer Chat Widget (`WebWidgetAdapter` consumer) with tenant selector, sample order selector, complaint input, and live polling/display of ticket status & reply.
  - Page 2 (`OpsDashboardPage`): Ops & Human-in-the-Loop Dashboard displaying `NEEDS_HUMAN_APPROVAL` tickets with `Approve` / `Reject` actions, Dead Letter Queue (`ticket-triage-dlq`) inspection list, and aggregated token usage + latency metrics from `ai_audit_logs`.
- **Rationale**: Keeps `api-server` strictly focused on API/Zod/Queue responsibilities while delivering a clean 2-page demo & ops interface included in `docker-compose up`.

