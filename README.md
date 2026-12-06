# Multi-Tenant Incident Triage & Action Engine

Hệ thống xử lý khiếu nại đơn hàng thương mại điện tử đa cửa hàng (Multi-Tenant) theo kiến trúc Event-Driven, bảo vệ an toàn tài chính bằng Backend Policy Engine xác định, Transactional Outbox và AI Guardrails (`@google/genai`).

## Architecture Overview

```mermaid
flowchart LR
  User["Customer Chat Widget / Webhook"] -->|"POST /api/v1/webhooks/tickets (<50ms)"| API["api-server (Fastify + Zod)"]
  Ops["Admin Ops Dashboard (web-portal :5173)"] -->|"/api/v1/ops/* & /api/v1/portal/*"| API
  API -->|"SET NX EX (Idempotency)"| Redis[("Redis 7 + BullMQ")]
  API -->|"INSERT PENDING (UNIQUE event_id)"| PG[("PostgreSQL 16 + pgvector")]
  API -->|"Enqueue ticket-triage"| Redis

  Redis -->|"Consume (3 retries, exp backoff)"| Worker["worker-server"]
  Worker -->|"1. Semantic Cache (>0.92)"| PG
  Worker -->|"2. Ground Truth + Hybrid RRF (tenant_id)"| PG
  Worker -->|"3. Function Calling (CircuitBreaker)"| Gemini["Gemini 3.8 Flash & Embedding-001"]
  Worker -->|"4. PolicyEngine + READ COMMITTED FOR UPDATE"| PG
  Worker -->|"5. Outbox Poller (SKIP LOCKED)"| PG
  Worker -->|"Dispatch via ChannelAdapter"| Redis
```

### Key Capabilities
- **Strict Process Isolation**: `api-server` chỉ validate Zod, kiểm tra idempotency (`SET NX EX` + DB `UNIQUE(event_id)`), lưu `PENDING` và đẩy BullMQ; `worker-server` xử lý AI, Policy Guardrails, Transactional Outbox và Watchdog độc lập.
- **Zero Paid External Services**: Mọi kênh chat và thanh toán đi qua `ChannelAdapter` (`WebWidgetAdapter`) và `PaymentAdapter` (`InternalWalletAdapter`).
- **Hardcoded AI Safety**: AI không được phép tự quyết định chuyển tiền; mọi lệnh `issueWalletRefund` bắt buộc đi qua `PolicyEngine` ở Backend (`amount <= 200.000 VND`, `order.status === 'DELIVERED'`, `order.total_amount - order.refunded_amount >= amount`), nếu vi phạm sẽ tự động chuyển `NEEDS_HUMAN_APPROVAL`.

---

## Quickstart (Single-Command Docker Runtime)

### 1. Cấu hình biến môi trường
```bash
cp .env.example .env
# Điền GEMINI_API_KEY vào .env (nếu chạy local test offline có thể để trống để dùng fallback deterministic embedding)
```

### 2. Khởi chạy toàn bộ 5 services chỉ với 1 lệnh
```bash
docker-compose up --build -d
```
Các services đang chạy:
- `postgres` (`pgvector/pgvector:pg16`): cổng `5432`
- `redis` (`redis:7-alpine`): cổng `6379`
- `api-server` (Fastify + Zod + auto-migrate): cổng `3000`
- `worker-server` (BullMQ Worker + Outbox Processor + Stuck Watchdog)
- `web-portal` (React + Vite + Nginx): truy cập tại `http://localhost:5173/` (Chat Simulator) và `http://localhost:5173/ops` (Admin Ops Dashboard)

### 3. Nạp dữ liệu mẫu & kiểm tra
```bash
npm install
npm run db:seed     # Nạp 2 tenants, 8 đơn hàng (DELIVERED/SHIPPING/CANCELLED), 5 chính sách
npm test            # Chạy toàn bộ unit & integration tests
npm run eval:ai     # Chạy benchmark đánh giá độ chính xác AI & Semantic Cache
```

---

## Architecture Decision Records (ADR)

### ADR-01: Tại sao chọn Hybrid Search (RRF: `pgvector` + `tsvector`) thay vì chỉ Vector Search?
- **Context**: Khiếu nại thương mại điện tử thường chứa đồng thời ý định ngữ nghĩa tự nhiên (*"hàng lỗi nhẹ muốn giữ lại dùng"*) và từ khóa chính xác (*"DELIVERED"*, *"SHIPPING"*, *"200.000 VND"*, mã SKU hoặc tên phụ kiện).
- **Decision**: Kết hợp tìm kiếm vector cosine (`pgvector` HNSW trên `embedding vector(768)`) và tìm kiếm toàn văn (`GIN` trên `search_vector tsvector`) bằng **Reciprocal Rank Fusion (RRF)**: `1/(60 + sem_rank) + 1/(60 + kw_rank)`, đồng thời lọc bắt buộc `WHERE tenant_id = $1` trong cả hai CTE trước khi hợp nhất.
- **Consequences**: Khắc phục điểm yếu của vector-only search khi gặp thuật ngữ chuyên biệt/con số chính xác, giữ nguyên kiến trúc chỉ 1 hệ quản trị PostgreSQL và triệt tiêu rò rỉ dữ liệu chéo giữa các tenants.

### ADR-02: Tại sao dùng Transactional Outbox + `FOR UPDATE SKIP LOCKED` + `READ COMMITTED` Row Locking?
- **Context**: Khi hoàn tiền, hệ thống phải đồng bộ 5 thay đổi (`orders.refunded_amount`, `customer_wallets.balance`, `wallet_transactions`, `tickets.status`, `ai_audit_logs`) và phát thông báo ra kênh ngoài (`WebWidgetAdapter`). Nếu gọi kênh ngoài trực tiếp trong transaction DB sẽ giữ lock lâu và gây lỗi dual-write (tiền đã cộng nhưng tin nhắn mất, hoặc ngược lại).
- **Decision**:
  1. `RefundService` chạy giao dịch `READ COMMITTED` kết hợp `SELECT ... FOR UPDATE` trên `orders`, `tickets`, và `customer_wallets` để tuần tự hóa các request hoàn tiền đồng thời trên cùng đơn hàng (ngăn double/over-refund qua `orders.refunded_amount`).
  2. Ghi sự kiện thông báo vào bảng `outbox_events` ngay trong cùng transaction đó.
  3. `OutboxProcessor` ở `worker-server` poll mỗi 2 giây bằng `SELECT ... FOR UPDATE SKIP LOCKED` để gửi qua `ChannelAdapter` và cập nhật `PROCESSED` / `retry_count`.
- **Consequences**: Đảm bảo atomic consistency 100% (tất cả cùng thành công hoặc cùng rollback), hỗ trợ scale nhiều instance worker mà không xử lý trùng outbox row.

### ADR-03: Cách hệ thống xử lý khi Gemini API sập hoặc quá tải (Circuit Breaker + DLQ + Watchdog)
- **Context**: LLM API bên ngoài có thể gặp latency tăng vọt, rate-limit (429), hoặc gián đoạn (503). Nếu để worker treo hoặc thử vô hạn sẽ làm nghẽn toàn bộ queue.
- **Decision**: Phối hợp 3 lớp phòng vệ độc lập:
  1. **Circuit Breaker (`CLOSED` / `OPEN` / `HALF_OPEN`)**: Mọi lời gọi `@google/genai` đều có timeout 15 giây; khi lỗi liên tiếp đạt ngưỡng (5 lần), mạch chuyển `OPEN` trong 30 giây để fail-fast thay vì treo worker, sau đó thử thăm dò `HALF_OPEN`.
  2. **BullMQ Retry + Dead Letter Queue**: Job lỗi được BullMQ retry tối đa 3 lần theo Exponential Backoff (`2s -> 4s -> 8s`); nếu vẫn thất bại, job bị đẩy sang `ticket-triage-dlq` và ticket chuyển `FAILED_DLQ` để hiển thị trên Ops Dashboard.
  3. **Stuck-Ticket Watchdog Cron**: Chạy mỗi 2 phút quét các ticket kẹt ở `PROCESSING` quá 3 phút (do worker crash giữa chừng) để tự động reset về `PENDING` (`retry_count < 3`) hoặc đưa vào DLQ.
- **Consequences**: Không có ticket nào bị rơi mất im lặng, bảo vệ thread pool của `worker-server` và giúp Ops quan sát trực tiếp sự cố qua DLQ Dashboard.

### ADR-04: Tách `api-server` vs `worker-server` & PostgreSQL `semantic_cache`
- `api-server` chỉ xử lý I/O nhẹ (`< 50 ms`) và không import `@google/genai` hay chạy job nặng.
- `semantic_cache` đặt trên PostgreSQL (`pgvector` HNSW + `tenant_id` + `policy_version`) giúp Redis giữ nguyên bản chuẩn `redis:7-alpine` nhẹ nhàng mà vẫn đạt cache hit `0` token khi cosine similarity `> 0.92`.
