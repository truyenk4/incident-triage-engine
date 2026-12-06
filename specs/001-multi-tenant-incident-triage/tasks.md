---
description: "Milestone-driven task list for Multi-Tenant Incident Triage & Action Engine"
---

# Tasks: Multi-Tenant Incident Triage & Action Engine

**Input**: Design documents from `/specs/001-multi-tenant-incident-triage/`
**Prerequisites**: [plan.md](file:///f:/Code/Project/incident-triage-engine/specs/001-multi-tenant-incident-triage/plan.md), [spec.md](file:///f:/Code/Project/incident-triage-engine/specs/001-multi-tenant-incident-triage/spec.md), [data-model.md](file:///f:/Code/Project/incident-triage-engine/specs/001-multi-tenant-incident-triage/data-model.md), [research.md](file:///f:/Code/Project/incident-triage-engine/specs/001-multi-tenant-incident-triage/research.md), [contracts/](file:///f:/Code/Project/incident-triage-engine/specs/001-multi-tenant-incident-triage/contracts/)

**Organization**: Tasks are structured into the **4 independent, testable Milestones** requested, mapped cleanly onto Spec Kit's Setup/Foundational, User Story (`US1`–`US4`), and Polish phases.

## Format: `[ID] [P?] [Story?] Description`

- **[P]**: Can run in parallel (different files, no dependencies on incomplete tasks)
- **[Story]**: User story traceability (`[US1]`, `[US2]`, `[US3]`, `[US4]`); omitted for Milestone 1 infrastructure/foundational tasks and final Polish tasks
- Every task cites exact file paths and, where applicable, canonical entity field definitions in [data-model.md](file:///f:/Code/Project/incident-triage-engine/specs/001-multi-tenant-incident-triage/data-model.md)

---

## Milestone 1: Infrastructure, Drizzle Schema, Migrations & Seed (`Setup + Foundational`)

**Goal**: Bring up PostgreSQL 16 (`pgvector`) and Redis 7 (`redis:7-alpine`) via Docker Compose, initialize strict TypeScript + `npm` + ESLint (`no-console`), define all 10 Drizzle tables, apply SQL migrations (with HNSW & GIN indexes), and execute `src/db/seed.ts`.

**Independent Test**: Run `docker-compose up -d postgres redis`, `npm run db:migrate`, and `npm run db:seed`; verify `pgvector` extension, all 10 tables, `idx_policy_documents_embedding_hnsw`, `idx_policy_documents_search_gin`, `idx_semantic_cache_embedding_hnsw`, 2 tenants, 8 orders (`DELIVERED`, `SHIPPING`, `CANCELLED`), and 5 policy documents exist in PostgreSQL.

- [X] T001 Initialize `npm` project (`package.json` scripts for `dev:api`, `dev:worker`, `build`, `db:migrate`, `db:seed`, `test`, `lint`, `eval:ai`), strict TypeScript config (`"strict": true`, `noImplicitAny`, `strictNullChecks`) in `package.json` and `tsconfig.json`
- [X] T002 [P] Configure ESLint enforcing `no-console: "error"` and TypeScript strict rules in `eslint.config.mjs` (and ignore/preserve boundary rules per `AGENTS.md`)
- [X] T003 [P] Create environment validation (Zod) and Pino JSON logger (`console.log` prohibited) in `src/config/env.ts` and `src/config/logger.ts`
- [X] T004 [P] Create `docker-compose.yml` defining `postgres` (`pgvector/pgvector:pg16` + healthcheck) and `redis` (`redis:7-alpine` + healthcheck) plus service placeholders for `api-server`, `worker-server`, and `web-portal`, alongside `.env.example`
- [X] T005 [P] Configure PostgreSQL connection pool, Drizzle client, and `drizzle.config.ts` in `src/db/client.ts` and `drizzle.config.ts`
- [X] T006 Define Drizzle schema for `tenants` (`tenants.id`, `tenants.slug`, `tenants.name`, `tenants.policy_version`, `tenants.created_at`), `policy_documents` (`policy_documents.id`, `policy_documents.tenant_id`, `policy_documents.title`, `policy_documents.chunk_index`, `policy_documents.content`, `policy_documents.embedding`, `policy_documents.search_vector`, `policy_documents.created_at`), `semantic_cache` (`semantic_cache.id`, `semantic_cache.tenant_id`, `semantic_cache.policy_version`, `semantic_cache.query_text`, `semantic_cache.embedding`, `semantic_cache.answer_text`, `semantic_cache.hit_count`, `semantic_cache.expires_at`, `semantic_cache.created_at`), `orders` (`orders.id`, `orders.tenant_id`, `orders.order_code`, `orders.customer_id`, `orders.status`, `orders.total_amount`, `orders.refunded_amount`, `orders.delivered_at`, `orders.created_at`), and `order_items` (`order_items.id`, `order_items.tenant_id`, `order_items.order_id`, `order_items.sku`, `order_items.product_name`, `order_items.quantity`, `order_items.unit_price`) per `data-model.md` in `src/db/schema.ts`
- [X] T007 Define Drizzle schema for `customer_wallets` (`customer_wallets.id`, `customer_wallets.tenant_id`, `customer_wallets.customer_id`, `customer_wallets.balance`, `customer_wallets.updated_at`), `wallet_transactions` (`wallet_transactions.id`, `wallet_transactions.tenant_id`, `wallet_transactions.wallet_id`, `wallet_transactions.ticket_id`, `wallet_transactions.order_id`, `wallet_transactions.type`, `wallet_transactions.amount`, `wallet_transactions.reason`, `wallet_transactions.idempotency_key`, `wallet_transactions.created_at`), `tickets` (`tickets.id`, `tickets.event_id`, `tickets.tenant_id`, `tickets.customer_id`, `tickets.order_id`, `tickets.message`, `tickets.status`, `tickets.proposed_action`, `tickets.proposed_refund_amount`, `tickets.proposed_reason`, `tickets.resolution_note`, `tickets.retry_count`, `tickets.processing_started_at`, `tickets.resolved_at`, `tickets.created_at`, `tickets.updated_at`), `ai_audit_logs` (`ai_audit_logs.id`, `ai_audit_logs.tenant_id`, `ai_audit_logs.ticket_id`, `ai_audit_logs.event_type`, `ai_audit_logs.model_name`, `ai_audit_logs.prompt_version`, `ai_audit_logs.retrieved_context`, `ai_audit_logs.tool_name`, `ai_audit_logs.tool_args`, `ai_audit_logs.policy_verdict`, `ai_audit_logs.prompt_tokens`, `ai_audit_logs.completion_tokens`, `ai_audit_logs.total_tokens`, `ai_audit_logs.latency_ms`, `ai_audit_logs.actor`, `ai_audit_logs.created_at`), and `outbox_events` (`outbox_events.id`, `outbox_events.tenant_id`, `outbox_events.ticket_id`, `outbox_events.event_type`, `outbox_events.channel`, `outbox_events.payload`, `outbox_events.status`, `outbox_events.retry_count`, `outbox_events.processed_at`, `outbox_events.created_at`) per `data-model.md` in `src/db/schema.ts` (depends on T006)
- [X] T008 Generate and customize SQL migration in `src/db/migrations/0000_init.sql` (plus programmatic runner `src/db/migrate.ts`) enabling `CREATE EXTENSION IF NOT EXISTS vector`, `GENERATED ALWAYS AS ... STORED` for `policy_documents.search_vector`, `idx_policy_documents_embedding_hnsw` (`USING hnsw (embedding vector_cosine_ops)`), `idx_policy_documents_search_gin` (`USING gin (search_vector)`), `idx_semantic_cache_embedding_hnsw`, `idx_tickets_stuck_scan`, `idx_outbox_pending`, and all `CHECK`/`UNIQUE` constraints from `data-model.md` (depends on T007)
- [X] T009 Verify and run existing `src/db/seed.ts` against migrated PostgreSQL (`npm run db:migrate && npm run db:seed`) and confirm 2 tenants, 8 orders (`DELIVERED`, `SHIPPING`, `CANCELLED`), wallets, and 5 `policy_documents` rows with `vector(768)` + `search_vector` (depends on T008)

**Checkpoint (Milestone 1)**: Database schema, vector/text indexes, Redis, and realistic seed data are live and verified.

---

## Milestone 2: API Server — Webhook Intake, Redis Idempotency & BullMQ Enqueue (`US1 Intake`)

**Goal**: Implement the isolated `api-server` process using Fastify + Zod, Redis `SET NX EX` + DB `UNIQUE(event_id)` idempotency, `< 50 ms` `PENDING` ticket persistence, and BullMQ `ticket-triage` job dispatch (with zero `@google/genai` or worker logic inside `api-server`).

**Independent Test**: Start `api-server`, send `POST /api/v1/webhooks/tickets` (verify `202 Accepted` in `< 50 ms`, ticket `PENDING` in PostgreSQL, job present in Redis BullMQ `ticket-triage`), then re-send the identical `event_id` (verify `200 OK` `{ status: "duplicate" }` and zero duplicate ticket/job).

- [X] T010 [P] Create shared Redis connection & BullMQ queue definitions (`ticket-triage` with `attempts: 3`, exponential backoff `2000ms`, and `ticket-triage-dlq`) per `contracts/adapters-and-tools.md` in `src/queue/queues.ts`
- [X] T011 [P] [US1] Implement webhook Zod schema (`event_id`, `tenant_id`, `customer_id`, `order_id`, `message` matching `contracts/api.openapi.yaml` and `tickets.*` in `data-model.md`), Redis fast-path idempotency (`SET idem:webhook:{event_id} "1" NX EX 86400`), `ON CONFLICT (event_id) DO NOTHING` `PENDING` ticket insert, and BullMQ enqueue in `src/api/routes/webhooks.ts`
- [X] T012 [US1] Create `api-server` Fastify entrypoint with `fastify-type-provider-zod`, Pino request logging, `/api/v1/health` (`postgres` + `redis` checks), and webhook route registration in `src/api/server.ts` (depends on T003, T005, T010, T011)
- [X] T013 [US1] Add integration test verifying `< 50 ms` `202 Accepted` intake, Zod `400` rejection on malformed payloads, and duplicate `event_id` returning `200 OK` without duplicate tickets or BullMQ jobs in `tests/integration/webhook-idempotency.test.ts` (depends on T012)

**Checkpoint (Milestone 2)**: `api-server` runs independently and passes webhook contract & idempotency tests.

---

## Milestone 3: Worker Server — Hybrid Search, Gemini Tool Calling, Policy Guardrails, Transactional Outbox & Watchdog (`US1`, `US2`, `US3`)

**Goal**: Implement the isolated `worker-server` process covering Adapters (`WebWidgetAdapter`, `InternalWalletAdapter`), tenant-scoped PostgreSQL `semantic_cache` (`US2`), Hybrid Search RRF (`pgvector` + `tsvector`), `@google/genai` (`gemini-3.8-flash`) Function Calling wrapped in `CircuitBreaker`, deterministic Backend `PolicyEngine` (`<= 200.000 VND`, `DELIVERED`, `order.total_amount - order.refunded_amount >= amount`), `RefundService` (`SERIALIZABLE` + `40001` retry + `SELECT ... FOR UPDATE`), `OutboxProcessor`, `StuckWatchdog` cron (`US3`), and `Dockerfile` + `docker-compose.yml` runtime for both backend processes.

**Independent Test**: Run `worker-server` against seeded data and verify: (a) general policy question hits PostgreSQL `semantic_cache` (`> 0.92`) with `0` tokens (`US2`), (b) `DELIVERED` order refund `<= 200.000 VND` executes atomically across `orders.refunded_amount`, `customer_wallets`, `wallet_transactions`, `tickets`, `ai_audit_logs`, and `outbox_events` (`US1`), (c) refund `> 200.000 VND` or non-`DELIVERED` or exceeding remaining amount moves ticket to `NEEDS_HUMAN_APPROVAL` (`US1`), and (d) 3 failed attempts move job to `ticket-triage-dlq` while tickets stuck `PROCESSING > 3 min` are recovered by the 2-min watchdog (`US3`).

### Adapters, Domain Guardrails & Atomic Refund Core (`US1`)

- [X] T014 [P] [US1] Implement `ChannelAdapter` interface and `WebWidgetAdapter` (persisting outbound widget messages in Redis list `widget:messages:{tenantId}:{ticketId}` with Pino logging) per `contracts/adapters-and-tools.md` in `src/adapters/channel.adapter.ts`
- [X] T015 [P] [US1] Implement `PaymentAdapter` interface and `InternalWalletAdapter` (crediting `customer_wallets.balance` and inserting `wallet_transactions` with `wallet_transactions.idempotency_key`) per `contracts/adapters-and-tools.md` and `data-model.md` in `src/adapters/payment.adapter.ts`
- [X] T016 [P] [US1] Implement hardcoded Backend `PolicyEngine` validating `amount <= 200_000`, `orders.status === 'DELIVERED'`, and `orders.total_amount - orders.refunded_amount >= amount` (returning `ALLOW` or `BLOCK_AMOUNT_LIMIT` / `BLOCK_ORDER_STATUS` / `BLOCK_EXCEEDS_TOTAL`) in `src/domain/policy-engine.ts`
- [X] T017 [US1] Implement `RefundService` executing inside `SERIALIZABLE` transaction with SQLSTATE `40001` retry loop (max 3 retries) + ordered `SELECT ... FOR UPDATE` (`orders` -> `customer_wallets` -> `tickets` scoped by `tenant_id`), re-checking remaining refundable balance, updating `orders.refunded_amount`, invoking `PaymentAdapter.refund()`, marking `tickets.status = 'RESOLVED'`, and inserting `ai_audit_logs` + `outbox_events` per `data-model.md` in `src/domain/refund-service.ts` (depends on T015, T016)

### AI Pipeline: Circuit Breaker, Embeddings, Hybrid Search, Semantic Cache & Agent (`US1` & `US2`)

- [X] T018 [P] [US1] Implement `CircuitBreaker` (`CLOSED` / `OPEN` / `HALF_OPEN` state machine, timeout 15s, failure threshold, 30s cooldown) in `src/ai/circuit-breaker.ts`
- [X] T019 [P] [US1] Implement `@google/genai` embedding client (`gemini-embedding-001`, `outputDimensionality: 768`) wrapped in `CircuitBreaker` (with deterministic test/offline mock support when configured) in `src/ai/embeddings.ts` (depends on T018)
- [X] T020 [US1] Implement tenant-scoped Hybrid Search RRF query combining `policy_documents.embedding` cosine `<=>` ranking and `policy_documents.search_vector @@ websearch_to_tsquery('simple', $q)` `ts_rank_cd` ranking (both CTEs strictly filtered by `policy_documents.tenant_id`, returning Top 3 chunks) in `src/ai/hybrid-search.ts` (depends on T006, T019)
- [X] T021 [US2] Implement PostgreSQL-backed `SemanticCacheService` querying `semantic_cache` (`semantic_cache.tenant_id`, `semantic_cache.policy_version`, `semantic_cache.expires_at`, HNSW cosine similarity `1 - (embedding <=> $q) > 0.92`, incrementing `semantic_cache.hit_count` and storing `isGeneralPolicyQuestion` replies) per `data-model.md` in `src/ai/semantic-cache.ts` (depends on T006, T019)
- [X] T022 [US1] Implement `TriageAgent` calling `@google/genai` (`gemini-3.8-flash`) via `CircuitBreaker` with `FunctionCallingConfigMode.ANY` and 3 declared tools (`replyCustomer`, `issueWalletRefund`, `escalateToHuman`), Zod argument parsing, Ground Truth order injection, and telemetry capture (`prompt_tokens`, `completion_tokens`, `total_tokens`, `latency_ms`, `prompt_version`, `retrieved_context` per `ai_audit_logs.*` in `data-model.md`) in `src/ai/triage-agent.ts` (depends on T018, T020)

### Worker Runner, Outbox Processor, Stuck-Ticket Watchdog & Container Wiring (`US1`, `US2`, `US3`)

- [X] T023 [US1] Implement 5-step `TriageProcessor` (`PROCESSING` claim -> `SemanticCacheService` hit (`US2`, `0` tokens) -> Ground Truth DB fetch (`orders`, `order_items`, `customer_wallets` by `tenant_id`) + RRF Top 3 -> `TriageAgent` -> `PolicyEngine` + `RefundService` / `NEEDS_HUMAN_APPROVAL` / `replyCustomer` + `outbox_events` + `ai_audit_logs`, plus BullMQ exhausted-failure handler pushing to `ticket-triage-dlq` and marking `tickets.status = 'FAILED_DLQ'`) in `src/worker/triage-processor.ts` (depends on T014, T017, T021, T022)
- [X] T024 [P] [US1] Implement `OutboxProcessor` polling `outbox_events` (`outbox_events.status = 'PENDING'` with `FOR UPDATE SKIP LOCKED`), dispatching via `ChannelAdapter.sendMessage()`, setting `outbox_events.status = 'PROCESSED'` and `outbox_events.processed_at = NOW()`, or incrementing `outbox_events.retry_count` (marking `'FAILED'` on max retries) per `data-model.md` in `src/worker/outbox-processor.ts` (depends on T014)
- [X] T025 [P] [US3] Implement `StuckWatchdog` running every 2 minutes to scan `tickets` where `tickets.status = 'PROCESSING'` and `tickets.processing_started_at < NOW() - INTERVAL '3 minutes'`, resetting to `PENDING` + incrementing `tickets.retry_count` + re-enqueueing if `< 3`, or moving to `ticket-triage-dlq` + `FAILED_DLQ` if `>= 3` in `src/worker/stuck-watchdog.ts` (depends on T010)
- [X] T026 [US1] Create `worker-server` entrypoint wiring BullMQ Worker (`ticket-triage`), `OutboxProcessor`, `StuckWatchdog`, and graceful shutdown in `src/worker/runner.ts` (depends on T023, T024, T025)
- [X] T027 Create multi-stage `Dockerfile` and finalize `api-server` + `worker-server` service definitions in `docker-compose.yml` so both processes run independently against `postgres` + `redis` (depends on T012, T026)

### Milestone 3 Unit & Integration Tests (`US1`, `US2`, `US3`)

- [X] T028 [P] [US1] Add unit tests for `PolicyEngine` boundary rules (`<= 200_000`, `> 200_000`, non-`DELIVERED`, cumulative `total_amount - refunded_amount < amount`) and `CircuitBreaker` state transitions in `tests/unit/policy-engine.test.ts` and `tests/unit/circuit-breaker.test.ts`
- [X] T029 [P] [US2] Add unit/integration test for PostgreSQL `semantic_cache` tenant isolation, `policy_version` invalidation, and `> 0.92` similarity hit returning `0` tokens in `tests/unit/semantic-cache.test.ts`
- [X] T030 [P] [US1] Add integration test verifying zero cross-tenant leakage in Hybrid Search RRF (`policy_documents`) and Ground Truth order lookup in `tests/integration/tenant-isolation-rrf.test.ts`
- [X] T031 [US1] Add integration test verifying concurrent refund safety (`RefundService` `SERIALIZABLE` + `40001` retry + `SELECT ... FOR UPDATE` + `orders.refunded_amount` cap preventing double/over-refund) in `tests/integration/refund-concurrency.test.ts` (depends on T017)

**Checkpoint (Milestone 3)**: `api-server` + `worker-server` run end-to-end via Docker Compose and pass all guardrail, concurrency, RRF isolation, cache, and watchdog checks.

---

## Milestone 4: Admin & Customer Chat Simulator Portal, AI Evaluation Script & ADR Documentation (`US4 + Polish`)

**Goal**: Expose Portal & Ops endpoints on `api-server`, build the 2-page React/Vite Portal (`ChatWidgetPage` + `OpsDashboardPage`) containerized in `docker-compose.yml`, write an automated AI evaluation script (`scripts/eval-ai.ts`), document Architecture Decision Records (ADR) in `README.md`, and run final validation.

**Independent Test**: Run `docker-compose up --build`, open `http://localhost:5173/` to submit simulated complaints across both seeded tenants, open `http://localhost:5173/ops` to Approve/Reject a `NEEDS_HUMAN_APPROVAL` ticket, inspect DLQ jobs and `ai_audit_logs` token/latency stats, and run `npm run eval:ai` + `npm test`.

### Portal & Ops API Endpoints on `api-server` (`US4`)

- [X] T032 [P] [US4] Implement Demo Chat Widget API routes (`GET /api/v1/portal/tenants` returning tenants, sample `orders` with `refunded_amount`, and policy titles; `GET /api/v1/portal/tickets/:id` returning tenant-scoped ticket status, `customer_wallets.balance`, and `WebWidgetAdapter` messages) per `contracts/api.openapi.yaml` in `src/api/routes/portal.ts`
- [X] T033 [P] [US4] Implement Ops Dashboard API routes (`GET /api/v1/ops/approvals`, `POST /api/v1/ops/tickets/:id/approve` invoking `RefundService` with `BYPASS_HUMAN_APPROVED` + `HUMAN_APPROVED` audit log, `POST /api/v1/ops/tickets/:id/reject` closing ticket `RESOLVED` + `HUMAN_REJECTED` audit log + `outbox_events`, `GET /api/v1/ops/dlq`, `GET /api/v1/ops/metrics` aggregating `ai_audit_logs.total_tokens` & `ai_audit_logs.latency_ms`) per `contracts/api.openapi.yaml` in `src/api/routes/ops.ts` (depends on T017)
- [X] T034 [US4] Register `portal.ts` and `ops.ts` routes in `src/api/server.ts` (depends on T012, T032, T033)

### Minimalist Frontend Portal (`US4`)

- [X] T035 [P] [US4] Scaffold React + TypeScript + Vite app and typed API client (`web/package.json`, `web/tsconfig.json`, `web/vite.config.ts`, `web/src/api/client.ts`)
- [X] T036 [P] [US4] Build Page 1 (`ChatWidgetPage`: tenant selector, sample order selector showing `status`/`total_amount`/`refunded_amount`, complaint input calling `POST /api/v1/webhooks/tickets`, and live status/widget reply polling) in `web/src/pages/ChatWidgetPage.tsx` (depends on T035)
- [X] T037 [P] [US4] Build Page 2 (`OpsDashboardPage`: `NEEDS_HUMAN_APPROVAL` ticket table with Approve/Reject actions, `ticket-triage-dlq` job list, and aggregated token usage + latency cards from `ai_audit_logs`) in `web/src/pages/OpsDashboardPage.tsx` (depends on T035)
- [X] T038 [US4] Wire router navigation between Page 1 (`/`) and Page 2 (`/ops`) in `web/src/App.tsx` and add Nginx reverse-proxy `web-portal` Dockerfile + service entry in `web/Dockerfile`, `web/nginx.conf`, and `docker-compose.yml` (depends on T036, T037)

### AI Accuracy Evaluation, ADR Documentation & Final Validation (`Polish`)

- [X] T039 Create AI evaluation script (`scripts/eval-ai.ts`) with a golden dataset of Vietnamese complaints (general policy Q&A, eligible refunds `<= 200k`, over-limit `> 200k`, `SHIPPING`/`CANCELLED` orders, prompt-injection attempts claiming fake order totals) verifying action accuracy, policy guardrail block rate, and Ground Truth adherence
- [X] T040 [P] Write `README.md` containing system overview, `docker-compose up` instructions, and concise Architecture Decision Records (ADRs) covering: (1) Process split `api-server` vs `worker-server`, (2) PostgreSQL `semantic_cache` vs Redis, (3) `SERIALIZABLE` + `40001` retry + `FOR UPDATE` + `orders.refunded_amount`, (4) Hardcoded Backend `PolicyEngine` + `CircuitBreaker`, (5) Adapter Pattern (`ChannelAdapter`/`PaymentAdapter`)
- [X] T041 Run full quality gate: `npm run lint` (zero `console.log`), `npm run build` (`tsc --noEmit` strict mode), `npm test`, `npm run eval:ai`, and end-to-end `docker-compose up --build` verification following `specs/001-multi-tenant-incident-triage/quickstart.md` (depends on T027, T034, T038, T039, T040)

---

## Dependencies & Execution Order

### Milestone & Phase Dependencies

```text
Milestone 1 (Setup + DB + Seed: T001-T009)
   │
   ├──> Milestone 2 (api-server Webhook + Idempotency + BullMQ: T010-T013)
   │       │
   │       └──> Milestone 3 (worker-server AI + Guardrails + Outbox + Watchdog: T014-T031)
   │               │
   │               └──> Milestone 4 (Portal API + React UI + Eval + ADR + Final Gate: T032-T041)
```

- **Milestone 1** blocks all subsequent milestones (`postgres`, `redis`, Drizzle `schema.ts`, migrations, and seeded data are required everywhere).
- **Milestone 2** depends only on Milestone 1 and can be validated standalone via `POST /api/v1/webhooks/tickets`.
- **Milestone 3** depends on Milestone 1 (`schema.ts`) and Milestone 2 (`src/queue/queues.ts`), and implements all core `US1` (auto-triage & refund), `US2` (semantic cache), and `US3` (DLQ & 2-min watchdog) behaviors.
- **Milestone 4** depends on Milestone 2 (`api-server` host) and Milestone 3 (`RefundService` + populated `ai_audit_logs`/`ticket-triage-dlq` data for Ops Dashboard & `eval-ai.ts`).

### Parallel Opportunities per Milestone

- **Milestone 1**: `T002`, `T003`, `T004`, `T005` run in parallel right after `T001`.
- **Milestone 2**: `T010` (`queues.ts`) and `T011` (`webhooks.ts` schema/handler) can be drafted in parallel before wiring `T012`.
- **Milestone 3**: `T014` (`WebWidgetAdapter`), `T015` (`InternalWalletAdapter`), `T016` (`PolicyEngine`), `T018` (`CircuitBreaker`) all run in parallel; `T024` (`OutboxProcessor`) and `T025` (`StuckWatchdog`) run in parallel; tests `T028`, `T029`, `T030` run in parallel.
- **Milestone 4**: `T032` (`portal.ts`), `T033` (`ops.ts`), and `T035` (`web/` scaffold) run in parallel; `T036` (`ChatWidgetPage`) and `T037` (`OpsDashboardPage`) run in parallel; `T039` (`eval-ai.ts`) and `T040` (`README.md` ADRs) run in parallel.

### Parallel Example: Milestone 3 Core Adapters & Guardrails

```bash
# Run concurrently once Milestone 2 is complete:
Task T014: "Implement ChannelAdapter & WebWidgetAdapter in src/adapters/channel.adapter.ts"
Task T015: "Implement PaymentAdapter & InternalWalletAdapter in src/adapters/payment.adapter.ts"
Task T016: "Implement Backend PolicyEngine in src/domain/policy-engine.ts"
Task T018: "Implement CircuitBreaker in src/ai/circuit-breaker.ts"
```

---

## Implementation Strategy

### Incremental Milestone Verification

1. **After Milestone 1**: Verify `docker-compose up -d postgres redis`, `npm run db:migrate`, and `npm run db:seed` populate 2 tenants, 8 orders, and 5 policy chunks with HNSW + GIN indexes.
2. **After Milestone 2 (Intake MVP)**: Run `api-server` standalone and verify `< 50 ms` `202 Accepted`, Redis + DB `event_id` idempotency (`200 OK` on duplicate), and `tests/integration/webhook-idempotency.test.ts`.
3. **After Milestone 3 (Full Backend Engine MVP)**: Run `api-server` + `worker-server` together and verify all `US1`–`US3` flows and tests (`policy-engine`, `circuit-breaker`, `semantic-cache`, `tenant-isolation-rrf`, `refund-concurrency`).
4. **After Milestone 4 (Complete Demo & Ops Workbench)**: Run `docker-compose up --build`, test Page 1 (Chat Widget) and Page 2 (Ops Dashboard), execute `npm run eval:ai`, and confirm zero `console.log` + strict TypeScript build pass.

