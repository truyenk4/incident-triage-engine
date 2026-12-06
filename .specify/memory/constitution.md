<!--
Sync Impact Report:
- Version change: template (unversioned) → 1.0.0
- Modified principles:
  - [PRINCIPLE_1_NAME] → I. Fixed Technology Stack (NON-NEGOTIABLE)
  - [PRINCIPLE_2_NAME] → II. Zero Paid External Services & Adapter Pattern
  - [PRINCIPLE_3_NAME] → III. Data Integrity & Concurrency
  - [PRINCIPLE_4_NAME] → IV. AI Safety & Guardrails (NON-NEGOTIABLE)
  - [PRINCIPLE_5_NAME] → V. Observability & Containerized Runtime
- Added sections:
  - Technical Constraints & Data Contracts
  - Development Workflow & Compliance Gates
  - Governance (populated rules and initial ratification metadata)
- Removed sections: None
- Follow-up TODOs: None
-->

# Incident Triage Engine Constitution

## Core Principles

### I. Fixed Technology Stack (NON-NEGOTIABLE)

Toàn bộ hệ thống BẮT BUỘC (MUST) sử dụng cố định bộ công nghệ sau, không được tự ý thay thế bằng framework hoặc dịch vụ khác nếu chưa sửa đổi Hiến pháp:
- **Runtime & Language**: Node.js với TypeScript ở chế độ `strict` (`"strict": true` trong `tsconfig.json`).
- **HTTP Framework**: Fastify hoặc Express.
- **ORM**: Prisma hoặc Drizzle ORM.
- **Database**: PostgreSQL kèm extension `pgvector` cho lưu trữ và truy vấn vector.
- **Queue & Cache**: Redis kết hợp thư viện `BullMQ` cho xử lý tác vụ bất đồng bộ.
- **AI SDK & Model**: Thư viện chính thức `@google/genai` sử dụng model `gemini-3.8-flash`.

**Rationale**: Cố định stack giúp đảm bảo tính nhất quán về type-safety, hiệu năng I/O, khả năng tái lập môi trường và tránh phân mảnh phụ thuộc trong quá trình phát triển.

### II. Zero Paid External Services & Adapter Pattern

Mọi tích hợp cổng thanh toán/hoàn tiền và kênh chat bên ngoài BẮT BUỘC (MUST) tuân thủ Adapter Pattern để không phụ thuộc dịch vụ trả phí bên ngoài:
- Toàn bộ kênh giao tiếp bên ngoài BẮT BUỘC (MUST) đi qua interface `ChannelAdapter`, với implementation mặc định là `WebWidgetAdapter`.
- Toàn bộ luồng thanh toán và hoàn tiền BẮT BUỘC (MUST) đi qua interface `PaymentAdapter`, với implementation mặc định là `InternalWalletAdapter`.
- Domain logic và application services KHÔNG ĐƯỢC PHÉP (MUST NOT) gọi trực tiếp SDK/API của bên thứ ba; mọi provider mở rộng chỉ được phép tích hợp thông qua các adapter mới triển khai đúng contract của interface chuẩn.

**Rationale**: Đảm bảo hệ thống chạy, kiểm thử và demo được end-to-end với chi phí hạ tầng bằng 0, đồng thời giữ nguyên core logic khi kết nối kênh/cổng thực tế về sau.

### III. Data Integrity & Concurrency

Hệ thống BẮT BUỘC (MUST) bảo vệ tuyệt đối tính toàn vẹn dữ liệu tài chính và trạng thái trước các yêu cầu trùng lặp hoặc đồng thời:
- **Webhook Idempotency**: Mọi webhook đầu vào BẮT BUỘC (MUST) kiểm tra `event_id` trong Redis hoặc Database trước khi thực thi nghiệp vụ. Mọi sự kiện trùng lặp `event_id` MUST bị bỏ qua an toàn hoặc trả về kết quả đã xử lý mà không tạo tác dụng phụ.
- **Transactional Refund**: Mọi thao tác cộng tiền ví hoàn (`refund`) BẮT BUỘC (MUST) chạy bên trong một Database Transaction với mức cô lập chặt chẽ (`SERIALIZABLE`, hoặc `REPEATABLE READ` kết hợp khóa dòng tường minh như `SELECT ... FOR UPDATE`) để triệt tiêu race condition và double-refund.
- **Outbox & Audit Trail**: Trong cùng Database Transaction với thao tác hoàn tiền, hệ thống BẮT BUỘC (MUST) ghi sự kiện phát sinh vào bảng `transactional_outbox` và ghi đầy đủ nhật ký kiểm toán vào bảng `audit_logs`.

**Rationale**: Ngăn chặn thất thoát tài chính do retry webhook, xử lý song song hoặc lỗi đồng bộ giữa DB và hàng đợi sự kiện.

### IV. AI Safety & Guardrails (NON-NEGOTIABLE)

Mô hình AI chỉ đóng vai trò hỗ trợ phân tích và đề xuất; quyền kiểm soát dữ liệu và quyết định tài chính BẮT BUỘC (MUST) thuộc về tầng Backend xác định:
- **Ground Truth Enforcement**: Hệ thống KHÔNG ĐƯỢC PHÉP (MUST NOT) tin tưởng dữ liệu đơn hàng, số tiền hay trạng thái do người dùng nhập trong prompt. Mọi bước xác minh và ra quyết định BẮT BUỘC (MUST) truy xuất dữ liệu đơn hàng thực tế từ Database làm Ground Truth.
- **Hardcoded Backend Policy Engine**: Policy Engine BẮT BUỘC (MUST) được lập trình cứng ở tầng Backend (MUST NOT giao cho LLM tự đánh giá bỏ qua rule). Hệ thống BẮT BUỘC (MUST) chặn mọi lệnh hoàn tiền có giá trị `> 200.000 VND` hoặc đơn hàng không ở trạng thái `DELIVERED`, đồng thời chuyển yêu cầu sang trạng thái `NEEDS_HUMAN_APPROVAL`.
- **Circuit Breaker & AI Telemetry**: Mọi lời gọi tới Gemini API qua `@google/genai` BẮT BUỘC (MUST) được bọc trong Circuit Breaker và lưu log đầy đủ cho mỗi lần gọi, bao gồm: `token usage`, `latency`, `prompt version`, và `retrieved context`.

**Rationale**: Phòng chống prompt injection, hallucination và sự cố gián đoạn từ LLM API, đồng thời cung cấp đầy đủ dữ liệu truy vết cho kiểm toán và tinh chỉnh prompt.

### V. Observability & Containerized Runtime

Hệ thống BẮT BUỘC (MUST) sẵn sàng vận hành đồng bộ và có khả năng quan sát chuẩn hóa ngay từ ngày đầu:
- **Single-Command Orchestration**: Toàn bộ các thành phần gồm `API`, `Worker`, `Postgres+pgvector`, và `Redis` BẮT BUỘC (MUST) khởi chạy và kết nối được với nhau chỉ bằng một lệnh duy nhất: `docker-compose up`.
- **Structured JSON Logging**: Toàn bộ log ứng dụng BẮT BUỘC (MUST) xuất theo định dạng JSON bằng thư viện `Pino`.
- **Prohibition of `console.log`**: CẤM TUYỆT ĐỐI (MUST NOT) sử dụng `console.log` (cũng như `console.info`, `console.warn`, `console.error` thô) trong mã nguồn ứng dụng; mọi thông điệp đều phải đi qua logger Pino có cấu trúc.

**Rationale**: Chuẩn hóa môi trường phát triển/vận hành chỉ với một bước khởi động và đảm bảo log có thể truy vấn, phân tích tự động trong container.

## Technical Constraints & Data Contracts

- **Database Schema**: PostgreSQL MUST kích hoạt extension `pgvector` khi khởi tạo container/migration; các bảng `transactional_outbox` và `audit_logs` MUST tồn tại như thành phần lõi của schema tài chính.
- **TypeScript Strictness**: Cấu hình compiler MUST bật `"strict": true` (bao gồm `noImplicitAny`, `strictNullChecks`) và không được phép vô hiệu hóa bằng `@ts-ignore` trừ khi có lý do ghi chú rõ ràng.
- **Adapter Boundaries**: Giao diện `ChannelAdapter` và `PaymentAdapter` MUST được định nghĩa rõ ràng tại tầng domain/application; `WebWidgetAdapter` và `InternalWalletAdapter` MUST được đăng ký làm default bindings khi khởi tạo ứng dụng.
- **Policy Thresholds**: Ngưỡng hoàn tiền tự động tối đa `200.000 VND` và điều kiện trạng thái đơn hàng `DELIVERED` MUST là hằng số/cấu hình được kiểm tra bắt buộc bởi Backend Policy Engine trước mọi lệnh gọi `PaymentAdapter`.

## Development Workflow & Compliance Gates

Mọi thay đổi kiến trúc, đặc tả tính năng (`spec.md`), kế hoạch kỹ thuật (`plan.md`), danh sách tác vụ (`tasks.md`) và Pull Request BẮT BUỘC (MUST) vượt qua các cổng kiểm tra sau trước khi hoàn tất:
- **Stack & Adapter Gate**: Xác nhận không đưa vào thư viện ngoài stack cố định và không gọi trực tiếp cổng thanh toán/kênh chat trả phí ngoài `ChannelAdapter` / `PaymentAdapter`.
- **Concurrency & Idempotency Gate**: Mọi endpoint webhook và flow hoàn tiền MUST có kiểm thử xác minh idempotency theo `event_id`, mức cô lập transaction, cùng ghi nhận đồng thời vào `transactional_outbox` và `audit_logs`.
- **AI Guardrails Gate**: Kiểm thử bắt buộc cho các ca biên của Policy Engine (số tiền `> 200.000 VND`, trạng thái khác `DELIVERED` -> `NEEDS_HUMAN_APPROVAL`), kiểm tra Ground Truth từ DB, Circuit Breaker fallback, và log telemetry của Gemini API.
- **Logging & Docker Gate**: Kiểm tra tĩnh đảm bảo không còn `console.log` trong source code và xác minh toàn stack (`API`, `Worker`, `Postgres+pgvector`, `Redis`) hoạt động qua `docker-compose up`.

## Governance

- **Supremacy**: Hiến pháp này có hiệu lực cao nhất, thay thế và ưu tiên hơn mọi quy ước code, tài liệu hoặc thực hành khác trong dự án. Mọi thiết kế trong `/speckit-specify` và `/speckit-plan` MUST tuân thủ toàn bộ 5 nguyên tắc cốt lõi trên.
- **Amendment Procedure**: Mọi đề xuất sửa đổi hoặc ngoại lệ đối với Hiến pháp MUST được lập thành văn bản kèm lý do kỹ thuật rõ ràng, kế hoạch di trú (migration plan) nếu ảnh hưởng dữ liệu/hợp đồng hiện có, và được phê duyệt trước khi áp dụng.
- **Versioning Policy**: Phiên bản Hiến pháp tuân theo Semantic Versioning (`MAJOR.MINOR.PATCH`):
  - `MAJOR`: Thay đổi không tương thích ngược, loại bỏ hoặc định nghĩa lại nguyên tắc bất di dịch.
  - `MINOR`: Bổ sung nguyên tắc mới hoặc mở rộng đáng kể phạm vi ràng buộc.
  - `PATCH`: Làm rõ câu chữ, sửa lỗi chính tả hoặc tinh chỉnh phi ngữ nghĩa.
- **Compliance Review**: Mọi code review và đánh giá Spec Kit (`/speckit-analyze`) MUST đối chiếu trực tiếp với Hiến pháp; mọi độ phức tạp phát sinh ngoài các nguyên tắc này MUST được giải trình cụ thể và ghi nhận rõ ràng.

**Version**: 1.0.0 | **Ratified**: 2026-12-06 | **Last Amended**: 2026-12-06
