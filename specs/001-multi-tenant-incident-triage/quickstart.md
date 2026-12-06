# Quickstart Validation Guide: Multi-Tenant Incident Triage & Action Engine

**Feature**: `001-multi-tenant-incident-triage` | **Date**: 2026-12-06

## 1. Prerequisites

- Docker & Docker Compose (`docker-compose up`)
- Node.js 22 LTS + `npm` (for local tests/seeding outside containers if needed)
- `.env` configured with `DATABASE_URL`, `REDIS_URL`, and `GEMINI_API_KEY` (optional offline fallback embedding mode supported during seeding)

## 2. Start Full Stack (Single Command)

```bash
docker-compose up --build
```

Expected running services:
- `postgres`: PostgreSQL 16 with `pgvector` extension enabled (`policy_documents`, `semantic_cache`, and transactional ledger)
- `redis`: Redis 7 (`redis:7-alpine`) for BullMQ queues, webhook idempotency, and simulated widget messages
- `api-server`: Fastify webhook & portal API (`http://localhost:3000`)
- `worker-server`: BullMQ `ticket-triage` consumer, Outbox processor, and 2-min stuck-ticket watchdog
- `web-portal`: Minimalist Customer Chat Widget + Ops & Human-in-the-Loop Dashboard (`http://localhost:5173`)

## 3. Apply Migrations & Run Seed Data

```bash
npm run db:migrate
npm run db:seed
```

Expected outcome from `src/db/seed.ts`:
- 2 tenants seeded (`Shop Giày Sneaker Hub` and `Cửa hàng Điện tử TechZone`)
- Sample orders across `DELIVERED`, `SHIPPING`, and `CANCELLED` statuses + `order_items` + `customer_wallets`
- 5 return/refund `policy_documents` with `vector(768)` embeddings and `tsvector` search vectors

## 4. End-to-End Validation Scenarios

1. **Webhook Acceptance & Idempotency**:
   - Send `POST /api/v1/webhooks/tickets` (see [api.openapi.yaml](file:///f:/Code/Project/incident-triage-engine/specs/001-multi-tenant-incident-triage/contracts/api.openapi.yaml)) with a new `event_id` -> verify `202 Accepted` in `< 50 ms` and ticket created in `PENDING`.
   - Re-send the identical `event_id` -> verify `200 OK` (`status: "duplicate"`) and no duplicate ticket/job.
2. **Auto-Refund Within Policy (`<= 200.000 VND`, `DELIVERED`)**:
   - Submit complaint on a `DELIVERED` order requesting `150000` VND refund -> verify ticket transitions to `RESOLVED`, `customer_wallets.balance` increments, `wallet_transactions`, `ai_audit_logs`, and `outbox_events` commit atomically.
3. **Backend Policy Guardrail (`> 200.000 VND` or `SHIPPING` / `CANCELLED`)**:
   - Submit complaint requesting `350000` VND refund or on a `SHIPPING` order -> verify refund is blocked, wallet balance unchanged, ticket moves to `NEEDS_HUMAN_APPROVAL`, and `ai_audit_logs` records `BLOCK_*`.
4. **Semantic Cache Hit (`> 0.92`)**:
   - Send a general policy question twice for the same tenant -> verify second request resolves with `event_type = 'CACHE_HIT'` and `total_tokens = 0`.
5. **Portal & Human-in-the-Loop**:
   - Open Page 1 (Chat Widget) at `http://localhost:5173/` to send live complaints.
   - Open Page 2 (Ops Dashboard) at `http://localhost:5173/ops` to Approve/Reject `NEEDS_HUMAN_APPROVAL` tickets, inspect `ticket-triage-dlq`, and review token/latency telemetry.
6. **Automated Verification Suite**:
   - Run `npm test` (unit + integration tests covering Policy Engine, RRF tenant isolation, idempotency, concurrency, and circuit breaker).

