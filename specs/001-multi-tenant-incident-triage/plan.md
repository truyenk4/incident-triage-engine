# Implementation Plan: Multi-Tenant Incident Triage & Action Engine

**Branch**: `001-multi-tenant-incident-triage` | **Date**: 2026-12-06 | **Spec**: [spec.md](file:///f:/Code/Project/incident-triage-engine/specs/001-multi-tenant-incident-triage/spec.md)

**Input**: Feature specification from `/specs/001-multi-tenant-incident-triage/spec.md`

## Summary

Xây dựng hệ thống Backend Multi-Tenant Incident Triage & Action Engine tách biệt hoàn toàn 2 process độc lập (`api-server` và `worker-server`), dùng Fastify + Zod, Drizzle ORM + PostgreSQL (`pgvector` `vector(768)` + `tsvector`), Redis + BullMQ, và `@google/genai` (`gemini-3.8-flash`). Toàn bộ dữ liệu, Semantic Cache (`semantic_cache` trên PostgreSQL + HNSW), và tìm kiếm Hybrid Search (RRF) đều lọc bắt buộc theo `tenant_id`; mọi lệnh hoàn tiền phải đi qua Policy Engine code cứng ở Backend (`<= 200.000 VND`, `DELIVERED`, `order.total_amount - order.refunded_amount >= amount`) và thực thi nguyên tử trong `SERIALIZABLE` transaction (kèm retry loop khi gặp Postgres `40001` và `SELECT ... FOR UPDATE`) cùng `outbox_events` và `ai_audit_logs`. Kèm cổng Admin & Demo Portal tối giản (Customer Chat Widget + Ops Dashboard) và khởi chạy đồng bộ qua `docker-compose up`.

## Technical Context

**Language/Version**: Node.js 22 LTS + TypeScript 5.x (`"strict": true`, `noImplicitAny`, `strictNullChecks`)
**Primary Dependencies**: Fastify 5, `fastify-type-provider-zod`, Zod, Drizzle ORM (`drizzle-orm` + `pg`), BullMQ + `ioredis`, `@google/genai` (`gemini-3.8-flash` & `gemini-embedding-001`), Pino (`pino`), React 19 + Vite (Frontend Portal)
**Storage**: PostgreSQL 16 + `pgvector` (`vector(768)` HNSW cho `policy_documents` & `semantic_cache` + `tsvector` GIN) và Redis 7 chuẩn (`redis:7-alpine` cho BullMQ queues, webhook idempotency keys, simulated widget message store)
**Testing**: Vitest (unit & integration tests cho Policy Engine, Circuit Breaker, RRF tenant isolation, webhook idempotency, concurrent refund transaction)
**Target Platform**: Linux Docker containers orchestrated via `docker-compose up`
**Project Type**: Multi-process backend (`api-server`, `worker-server`) + minimalist web portal (`web/`)
**Performance Goals**: Webhook acceptance (`POST /api/v1/webhooks/tickets`) `< 50 ms`; Semantic cache hit (`> 0.92`) `< 20 ms` với `0` Gemini tokens
**Constraints**: Zero paid external services (`WebWidgetAdapter` + `InternalWalletAdapter`), 100% Pino JSON logging (cấm `console.log`), hard backend policy cap `200.000 VND` & `DELIVERED` order status, `npm` package manager
**Scale/Scope**: Multi-tenant e-commerce complaint triage (~100–1,000 req/min burst), 10 PostgreSQL tables, 2 Portal UI pages

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| Principle | Compliance Verification | Status |
|-----------|------------------------|--------|
| **I. Fixed Technology Stack** | Node.js TypeScript strict mode, Fastify, Drizzle ORM, PostgreSQL + `pgvector`, Redis + `BullMQ`, `@google/genai` (`gemini-3.8-flash`) | PASS |
| **II. Zero Paid External Services & Adapter Pattern** | `ChannelAdapter` (`WebWidgetAdapter`) & `PaymentAdapter` (`InternalWalletAdapter`) defined in `src/adapters/` with zero third-party paid calls | PASS |
| **III. Data Integrity & Concurrency** | Webhook `event_id` idempotency in Redis (`SET NX EX`) + DB `UNIQUE(event_id)`; refund inside `SERIALIZABLE` transaction (with retry loop on SQLSTATE `40001`) + `SELECT ... FOR UPDATE` on `orders`, `customer_wallets`, `tickets`, updating `orders.refunded_amount`, `customer_wallets`, `wallet_transactions`, `tickets`, `ai_audit_logs` (fulfilling `audit_logs`), and `outbox_events` (fulfilling `transactional_outbox`) | PASS |
| **IV. AI Safety & Guardrails** | DB Ground Truth (`orders`, `order_items`, `customer_wallets` by `tenant_id`); hardcoded Backend `PolicyEngine` blocking `> 200.000 VND` or status `!== 'DELIVERED'` or `order.total_amount - order.refunded_amount < amount` -> `NEEDS_HUMAN_APPROVAL`; Gemini calls wrapped in `CircuitBreaker` + telemetry logged to `ai_audit_logs` | PASS |
| **V. Observability & Containerized Runtime** | Single `docker-compose.yml` (`postgres`, `redis`, `api-server`, `worker-server`, `web-portal`); Pino JSON logging enforced; ESLint `no-console: "error"` | PASS |

*Post-Phase 1 Re-check*: Schema (`data-model.md`), OpenAPI & adapter contracts (`contracts/`), and process split maintain 100% alignment with all 5 principles; zero unjustified complexity added.

## Project Structure

### Documentation (this feature)

```text
specs/001-multi-tenant-incident-triage/
├── plan.md              # This file (/speckit-plan output)
├── research.md          # Phase 0 architecture decisions
├── data-model.md        # Phase 1 PostgreSQL + pgvector + tsvector schema
├── quickstart.md        # Phase 1 end-to-end validation guide
├── contracts/
│   ├── api.openapi.yaml         # HTTP contracts for api-server & portal
│   └── adapters-and-tools.md    # ChannelAdapter, PaymentAdapter, BullMQ & Gemini tool schemas
└── tasks.md             # Phase 2 output (/speckit-tasks - not created here)
```

### Source Code (repository root)

```text
docker-compose.yml
Dockerfile
package.json
tsconfig.json
drizzle.config.ts

src/
├── config/
│   ├── env.ts                 # Zod-validated environment config
│   └── logger.ts              # Shared Pino JSON logger (no console.log)
├── db/
│   ├── client.ts              # pg Pool + Drizzle ORM instance
│   ├── schema.ts              # 10 Drizzle tables + pgvector/tsvector definitions
│   ├── migrations/            # SQL migrations (CREATE EXTENSION vector, HNSW, GIN)
│   └── seed.ts                # Pre-built realistic seed for 2 tenants + 5 policies
├── adapters/
│   ├── channel.adapter.ts     # ChannelAdapter interface + WebWidgetAdapter
│   └── payment.adapter.ts     # PaymentAdapter interface + InternalWalletAdapter
├── domain/
│   ├── policy-engine.ts       # Hardcoded refund guardrails (<= 200k, DELIVERED, remaining >= amount)
│   └── refund-service.ts      # SERIALIZABLE + 40001 retry + FOR UPDATE atomic tx (order + wallet + ledger + ticket + audit + outbox)
├── ai/
│   ├── circuit-breaker.ts     # CLOSED/OPEN/HALF_OPEN breaker around @google/genai
│   ├── embeddings.ts          # gemini-embedding-001 (768 dims) wrapper
│   ├── hybrid-search.ts       # Tenant-scoped RRF (pgvector cosine + tsvector ts_rank_cd)
│   ├── semantic-cache.ts      # PostgreSQL semantic_cache (pgvector HNSW, > 0.92 similarity, 0 tokens)
│   └── triage-agent.ts        # gemini-3.8-flash Function Calling (3 tools) + Zod validation
├── queue/
│   └── queues.ts              # BullMQ ticket-triage & ticket-triage-dlq definitions
├── api/                       # Process 1: api-server (HTTP + Zod + Enqueue only)
│   ├── server.ts              # Fastify entrypoint
│   └── routes/
│       ├── webhooks.ts        # POST /api/v1/webhooks/tickets (idempotency + <50ms 202)
│       ├── portal.ts          # Demo widget tenant/order & ticket polling routes
│       └── ops.ts             # NEEDS_HUMAN_APPROVAL approve/reject, DLQ, audit metrics
└── worker/                    # Process 2: worker-server (BullMQ + AI + Outbox + Cron)
    ├── runner.ts              # Worker process entrypoint
    ├── triage-processor.ts    # 5-step worker pipeline (Cache -> Ground Truth/RRF -> Gemini -> Policy -> Tx)
    ├── outbox-processor.ts    # Polls outbox_events (FOR UPDATE SKIP LOCKED) -> ChannelAdapter
    └── stuck-watchdog.ts      # Every 2 min cron scanning PROCESSING > 3 min

web/                           # Admin & Demo Portal (React + Vite + TypeScript)
├── src/
│   ├── pages/
│   │   ├── ChatWidgetPage.tsx # Page 1: Simulated Customer Chat Widget
│   │   └── OpsDashboardPage.tsx # Page 2: Approvals, DLQ & AI Telemetry Dashboard
│   └── api/client.ts          # Typed fetch client to api-server

tests/
├── unit/
│   ├── policy-engine.test.ts
│   ├── circuit-breaker.test.ts
│   └── semantic-cache.test.ts
└── integration/
    ├── webhook-idempotency.test.ts
    ├── tenant-isolation-rrf.test.ts
    └── refund-concurrency.test.ts
```

**Structure Decision**: Tách rõ hai runtime entrypoints `src/api/server.ts` (`api-server`) và `src/worker/runner.ts` (`worker-server`) chạy ở 2 container/process độc lập, dùng chung `src/db/`, `src/domain/`, `src/adapters/`, và `src/config/logger.ts` để đảm bảo single source of truth cho Drizzle schema và TypeScript strict types mà không sinh trùng lặp code. Frontend Portal đặt tách trong `web/` và đóng gói thành container `web-portal` trong `docker-compose.yml` (reverse-proxy `/api` sang `api-server`).

## Process Architecture & Data Flow

### Process 1: `api-server` (`src/api/server.ts`)
- Chỉ thực hiện: nhận HTTP request, validate bằng **Zod**, kiểm tra idempotency (`event_id` trong Redis `SET NX EX` + PostgreSQL `UNIQUE`), lưu ticket `PENDING`, đẩy job vào BullMQ `ticket-triage`, và phục vụ truy vấn + thao tác Ops/Portal (`Approve`/`Reject` gọi chung `RefundService` ở tầng domain trong transaction cô lập).
- Tuyệt đối không import `@google/genai`, không chạy BullMQ `Worker`, không chạy Outbox poller.

### Process 2: `worker-server` (`src/worker/runner.ts`)
Chạy song song 3 vòng xử lý độc lập trong cùng worker process:
1. **`ticket-triage` BullMQ Worker** (`attempts: 3`, `backoff: exponential 2000ms`):
   - **Step 0 (Claim)**: Đổi trạng thái ticket sang `PROCESSING` và set `processing_started_at = NOW()`.
   - **Step 1 (Semantic Cache)**: Kiểm tra câu hỏi chính sách chung theo `tenant_id` trong bảng PostgreSQL `semantic_cache` (`pgvector` HNSW cosine similarity `> 0.92`, khớp `policy_version`). Nếu trúng -> ghi `ai_audit_logs` (`total_tokens = 0`), ghi `outbox_events`, cập nhật `RESOLVED` ngay.
   - **Step 2 (Context Gathering)**: Truy vấn Ground Truth (`orders`, `order_items`, `customer_wallets`) theo `(tenant_id, order_id)` và chạy Hybrid Search RRF (`pgvector` + `tsvector`) lấy Top 3 `policy_documents` của đúng `tenant_id`.
   - **Step 3 (Agent Execution)**: Gọi `gemini-3.8-flash` qua `CircuitBreaker` với Function Calling (`replyCustomer`, `issueWalletRefund`, `escalateToHuman`), validate output bằng Zod và log telemetry vào `ai_audit_logs`.
   - **Step 4 (Backend Policy Guardrails)**: Nếu tool là `issueWalletRefund`, chạy `PolicyEngine.evaluateRefund(order, amount)` (`amount <= 200_000`, `order.status === 'DELIVERED'`, `order.totalAmount - order.refundedAmount >= amount`). Nếu vi phạm -> chặn hoàn tiền, ghi `POLICY_BLOCK`, chuyển ticket sang `NEEDS_HUMAN_APPROVAL`.
   - **Step 5 (Transactional Outbox)**: Thực thi `RefundService` (`SERIALIZABLE` + retry loop cho Postgres `40001` + `SELECT ... FOR UPDATE` trên `orders`, `customer_wallets`, `tickets`) gọi `InternalWalletAdapter.refund()` (cập nhật `orders.refunded_amount`, cộng `customer_wallets`, ghi `wallet_transactions`, cập nhật ticket `RESOLVED`, ghi `ai_audit_logs`, ghi `outbox_events`).
   - **DLQ Handling**: Job lỗi đủ 3 lần được đẩy sang `ticket-triage-dlq` và ticket đánh dấu `FAILED_DLQ`.
2. **Outbox Processor**: Poll `outbox_events` (`PENDING`) mỗi 2 giây bằng `FOR UPDATE SKIP LOCKED`, gửi qua `WebWidgetAdapter` (`ChannelAdapter`), cập nhật `status = 'PROCESSED'` (hoặc tăng `retry_count` nếu lỗi).
3. **Stuck-Ticket Watchdog Cron**: Chạy mỗi 2 phút quét `tickets WHERE status = 'PROCESSING' AND processing_started_at < NOW() - INTERVAL '3 minutes'`. Nếu `retry_count < 3` thì reset về `PENDING`, tăng `retry_count` và enqueue lại; nếu `>= 3` thì đánh dấu `FAILED_DLQ` và đẩy vào `ticket-triage-dlq`.

## Pre-Built Seed Artifact

Theo yêu cầu bắt buộc của bước lập kế hoạch, file [src/db/seed.ts](file:///f:/Code/Project/incident-triage-engine/src/db/seed.ts) đã được chuẩn bị sẵn với dữ liệu thực tế cho 2 tenants (**Shop Giày Sneaker Hub** và **Cửa hàng Điện tử TechZone**), các đơn hàng đủ 3 trạng thái `DELIVERED`, `SHIPPING`, `CANCELLED` (kèm `order_items` và `customer_wallets`), và **5 tài liệu chính sách đổi trả/hoàn tiền** sẵn sàng tạo vector embedding 768 chiều để test ngay khi khởi chạy.

## Complexity Tracking

> Không có vi phạm Hiến pháp; bảng này không cần ngoại lệ.

| Violation | Why Needed | Simpler Alternative Rejected Because |
|-----------|------------|-------------------------------------|
| *None* | *All 5 Constitution principles satisfied directly* | *N/A* |
