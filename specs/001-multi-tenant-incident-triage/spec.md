# Feature Specification: Multi-Tenant Incident Triage & Action Engine

**Feature Branch**: `001-multi-tenant-incident-triage`

**Created**: 2026-12-06

**Status**: Draft

**Input**: User description: "Xây dựng hệ thống Backend Multi-Tenant Incident Triage & Action Engine tự động tiếp nhận, phân loại và xử lý khiếu nại đơn hàng thương mại điện tử gồm: (1) Quản lý Multi-Tenant & Knowledge Base với chunking, vector embedding 768 dims và hybrid search lọc tuyệt đối theo tenant_id; (2) Tiếp nhận webhook bất đồng bộ kiểm tra idempotency theo event_id, lưu ticket PENDING và phản hồi dưới 50ms; (3) Worker xử lý AI với Semantic Cache (> 0.92), Context Gathering (đơn hàng + Top 3 điều khoản chính sách qua Hybrid Search RRF), Agent Execution với 3 action (reply, wallet refund, escalate), Backend Policy Guardrails (<= 200.000 VND, DELIVERED, total >= amount -> NEEDS_HUMAN_APPROVAL), và Transactional Outbox hoàn tiền ví nội bộ; (4) Resilience & Chaos Handling (retry 3 lần exponential backoff, DLQ, quét ticket kẹt PROCESSING mỗi 2 phút); (5) Admin & Demo Portal gồm trang Customer Chat Widget giả lập và trang Ops & Human-in-the-loop Dashboard."

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Tiếp nhận và xử lý tự động khiếu nại đơn hàng theo từng cửa hàng (Priority: P1)

Khách hàng của một cửa hàng (tenant) gửi khiếu nại về đơn hàng thông qua kênh tiếp nhận. Hệ thống xác nhận tiếp nhận ngay lập tức, loại bỏ sự kiện trùng lặp, đối chiếu dữ liệu đơn hàng thực tế của đúng cửa hàng đó cùng 3 điều khoản chính sách đổi trả/hoàn tiền liên quan nhất, sau đó tự động phản hồi tư vấn, hoàn tiền hợp lệ vào ví nội bộ, hoặc chuyển sang nhân viên duyệt khi vượt ngưỡng chính sách.

**Why this priority**: Đây là luồng giá trị cốt lõi của toàn bộ hệ thống: tự động hóa tiếp nhận và xử lý khiếu nại chính xác, an toàn tài chính và cô lập dữ liệu giữa các cửa hàng.

**Independent Test**: Có thể kiểm thử độc lập bằng cách gửi một yêu cầu khiếu nại kèm mã sự kiện, mã cửa hàng, mã khách hàng, mã đơn hàng và nội dung khiếu nại, sau đó quan sát trạng thái tiếp nhận tức thì, quá trình phân loại, áp dụng quy tắc chính sách và kết quả cập nhật trên ticket/ví nội bộ.

**Acceptance Scenarios**:

1. **Given** một sự kiện khiếu nại mới hợp lệ của cửa hàng A cho đơn hàng đã giao (`DELIVERED`) có giá trị 500.000 VND và khách hàng yêu cầu hoàn tiền 150.000 VND phù hợp chính sách của cửa hàng A, **When** hệ thống tiếp nhận và xử lý khiếu nại, **Then** hệ thống xác nhận tiếp nhận dưới 50 ms ở trạng thái `PENDING`, thực hiện hoàn 150.000 VND vào ví nội bộ của khách hàng một cách nguyên tử, ghi nhận giao dịch ví, nhật ký kiểm toán và sự kiện thông báo đầu ra, đồng thời chuyển ticket sang trạng thái `RESOLVED`.
2. **Given** một sự kiện khiếu nại yêu cầu hoàn tiền 250.000 VND (vượt ngưỡng 200.000 VND) hoặc gắn với đơn hàng chưa ở trạng thái `DELIVERED` hoặc số tiền yêu cầu lớn hơn tổng giá trị đơn hàng, **When** quy trình tự động đề xuất hành động hoàn tiền, **Then** bộ kiểm soát chính sách ở tầng xử lý trung tâm chặn lệnh hoàn tiền, không thay đổi số dư ví, chuyển ticket sang trạng thái `NEEDS_HUMAN_APPROVAL` và ghi nhận lý do vào nhật ký kiểm toán.
3. **Given** một sự kiện khiếu nại có cùng mã định danh sự kiện (`event_id`) đã từng được tiếp nhận trước đó, **When** sự kiện đó được gửi lại, **Then** hệ thống nhận diện trùng lặp ngay lập tức, phản hồi xác nhận đã ghi nhận mà không tạo ticket mới và không thực thi lại hành động hoàn tiền hay gửi thông báo trùng lặp.
4. **Given** hai cửa hàng A và B đều có quy định đổi trả khác nhau lưu trong kho tri thức, **When** xử lý khiếu nại của cửa hàng A, **Then** mọi truy vấn dữ liệu đơn hàng, ví khách hàng và tìm kiếm điều khoản chính sách chỉ trả về dữ liệu thuộc cửa hàng A và không bao giờ làm rò rỉ thông tin của cửa hàng B.

---

### User Story 2 - Trả lời nhanh câu hỏi chính sách lặp lại qua bộ nhớ đệm ngữ nghĩa (Priority: P2)

Khi khách hàng của một cửa hàng đặt câu hỏi chung về chính sách đổi trả/hoàn tiền có ý nghĩa tương đồng cao với câu hỏi đã từng được giải đáp trước đó của cùng cửa hàng, hệ thống trả lời ngay lập tức từ bộ nhớ đệm ngữ nghĩa mà không tiêu tốn lượt suy luận AI.

**Why this priority**: Giảm mạnh độ trễ phản hồi và chi phí suy luận cho các thắc mắc chính sách lặp lại, đồng thời vẫn giữ nguyên độ chính xác theo từng cửa hàng.

**Independent Test**: Gửi hai câu hỏi chính sách chung có nội dung diễn đạt khác nhau nhưng tương đồng ngữ nghĩa (> 0,92) cho cùng một cửa hàng và kiểm tra câu hỏi thứ hai được phản hồi ngay với mức tiêu thụ token AI bằng 0.

**Acceptance Scenarios**:

1. **Given** cửa hàng A đã có câu hỏi chính sách chung và câu trả lời được lưu trong bộ nhớ đệm ngữ nghĩa của cửa hàng A, **When** một khách hàng khác của cửa hàng A gửi câu hỏi mới có độ tương đồng ngữ nghĩa lớn hơn 0,92, **Then** hệ thống trả lời ngay từ bộ nhớ đệm, chuyển ticket sang `RESOLVED` và ghi nhận mức tiêu thụ token AI bằng 0 trong nhật ký kiểm toán.
2. **Given** cửa hàng A có câu trả lời đệm cho một chính sách, **When** khách hàng của cửa hàng B gửi câu hỏi tương tự, **Then** hệ thống không sử dụng kết quả đệm của cửa hàng A mà phải truy xuất và xử lý theo chính sách riêng của cửa hàng B.

---

### User Story 3 - Khả năng phục hồi khi gặp sự cố và xử lý tác vụ bị treo (Priority: P2)

Khi quá trình xử lý khiếu nại gặp lỗi tạm thời (ví dụ gián đoạn dịch vụ AI hoặc lỗi kết nối nhất thời) hoặc bị kẹt giữa chừng, hệ thống tự động thử lại theo cơ chế giãn cách tăng dần, cô lập tác vụ lỗi liên tiếp vào hàng đợi lỗi (DLQ) và tự động dọn/khôi phục các ticket bị treo quá thời gian cho phép.

**Why this priority**: Đảm bảo không có khiếu nại nào bị rơi mất im lặng hoặc kẹt vĩnh viễn ở trạng thái trung gian khi vận hành thực tế.

**Independent Test**: Mô phỏng lỗi xử lý tạm thời ở lần chạy đầu, lỗi liên tiếp 3 lần, và tình trạng ticket kẹt ở trạng thái `PROCESSING` quá 3 phút để xác minh thử lại tự động, đẩy vào DLQ và khôi phục bởi tiến trình quét định kỳ.

**Acceptance Scenarios**:

1. **Given** một tác vụ xử lý ticket gặp lỗi tạm thời, **When** tác vụ thất bại ở lần 1 hoặc lần 2, **Then** hệ thống tự động lên lịch thử lại tối đa 3 lần với khoảng thời gian chờ tăng dần theo cấp số nhân.
2. **Given** một tác vụ xử lý ticket thất bại liên tiếp đủ 3 lần, **When** lần thử cuối cùng kết thúc không thành công, **Then** hệ thống chuyển tác vụ đó vào hàng đợi lỗi (Dead Letter Queue) để nhân viên vận hành theo dõi.
3. **Given** một ticket bị kẹt ở trạng thái `PROCESSING` lâu hơn 3 phút do sự cố worker dừng đột ngột, **When** tác vụ quét định kỳ chạy mỗi 2 phút kích hoạt, **Then** hệ thống phát hiện ticket bị kẹt và đặt lại để xử lý lại hoặc chuyển vào hàng đợi lỗi nếu đã hết số lần thử cho phép.

---

### User Story 4 - Cổng tương tác thử nghiệm cho khách hàng và Bảng điều khiển vận hành (Priority: P3)

Nhân viên kiểm thử/demo có thể giả lập trải nghiệm khách hàng qua khung chat mẫu theo từng cửa hàng và đơn hàng, còn nhân viên vận hành có thể xem và phê duyệt/từ chối các khiếu nại chờ duyệt (`NEEDS_HUMAN_APPROVAL`), theo dõi hàng đợi lỗi và xem thống kê hiệu năng/token tiêu thụ.

**Why this priority**: Giúp kiểm chứng trực quan luồng end-to-end, thực hiện quy trình Human-in-the-Loop bắt buộc cho các ca rủi ro cao, và giám sát sức khỏe hệ thống không cần truy cập trực tiếp vào cơ sở dữ liệu.

**Independent Test**: Mở giao diện cổng web, gửi khiếu nại thử nghiệm từ trang chat giả lập, sau đó chuyển sang trang vận hành để phê duyệt hoặc từ chối một ticket `NEEDS_HUMAN_APPROVAL`, kiểm tra danh sách DLQ và bảng thống kê từ nhật ký kiểm toán.

**Acceptance Scenarios**:

1. **Given** người dùng mở trang Khung chat giả lập khách hàng, **When** người dùng chọn một cửa hàng, chọn một đơn hàng mẫu thuộc cửa hàng đó và gửi nội dung khiếu nại, **Then** hệ thống tiếp nhận khiếu nại, hiển thị trạng thái xử lý và phản hồi kết quả tương ứng của cửa hàng/đơn hàng đã chọn.
2. **Given** có các ticket đang ở trạng thái `NEEDS_HUMAN_APPROVAL`, **When** nhân viên vận hành mở trang Bảng điều khiển vận hành và nhấn "Phê duyệt" (Approve) một yêu cầu hoàn tiền hợp lệ, **Then** hệ thống thực hiện cộng tiền ví nội bộ, ghi giao dịch ví, ghi nhật ký kiểm toán kèm thông tin người duyệt, phát sinh sự kiện đầu ra và chuyển ticket sang `RESOLVED`.
3. **Given** có một ticket ở trạng thái `NEEDS_HUMAN_APPROVAL`, **When** nhân viên vận hành nhấn "Từ chối" (Reject), **Then** số dư ví khách hàng không thay đổi, ticket được đóng/chuyển `RESOLVED` với kết quả từ chối và sự kiện thông báo từ chối được ghi nhận.
4. **Given** hệ thống đã xử lý nhiều ticket (bao gồm ca thành công, ca lỗi vào DLQ và ca có gọi AI), **When** nhân viên vận hành xem trang Bảng điều khiển vận hành, **Then** trang hiển thị đầy đủ danh sách tác vụ trong DLQ cùng thống kê tổng lượng token tiêu thụ và độ trễ trung bình/tổng hợp từ nhật ký kiểm toán.

---

### Edge Cases

- Khiếu nại gửi kèm mã đơn hàng không tồn tại hoặc không thuộc về cửa hàng (`tenant_id`) được khai báo: hệ thống không thực hiện hoàn tiền và chuyển ticket sang `NEEDS_HUMAN_APPROVAL` hoặc từ chối xử lý an toàn mà không tiết lộ thông tin đơn hàng của cửa hàng khác.
- Khách hàng nhập thông tin giả mạo trong nội dung tin nhắn (ví dụ tự khai đơn hàng đã giao hoặc tổng tiền cao hơn thực tế): hệ thống bỏ qua mọi khẳng định chưa xác thực trong tin nhắn và chỉ dùng dữ liệu đơn hàng thực tế làm căn cứ ra quyết định.
- Hai yêu cầu hoặc hai lần thử lại cùng cố gắng hoàn tiền cho cùng một đơn hàng diễn ra đồng thời: cơ chế giao dịch cô lập chặt chẽ đảm bảo chỉ một thao tác hoàn tiền thành công, không gây cộng tiền ví hai lần.
- Bộ chính sách của cửa hàng chưa có điều khoản khớp hoặc dịch vụ suy luận AI tạm thời quá tải/mở cầu dao ngắt mạch (circuit breaker): ticket không tự ý hoàn tiền, được chuyển sang thử lại hoặc `NEEDS_HUMAN_APPROVAL` tùy loại lỗi.
- Câu hỏi có nhắc tới mã đơn hàng hoặc yêu cầu hành động tài chính cụ thể dù ngữ nghĩa gần giống câu hỏi trước: hệ thống chỉ áp dụng bộ nhớ đệm ngữ nghĩa cho câu hỏi chính sách chung, không trả lời sai bằng kết quả đệm cho yêu cầu gắn với trạng thái đơn hàng cụ thể.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Hệ thống MUST hỗ trợ đa cửa hàng (multi-tenancy) theo `tenant_id`, lưu trữ riêng biệt hồ sơ cửa hàng, đơn hàng, ví khách hàng, tài liệu chính sách và bộ nhớ đệm của từng cửa hàng.
- **FR-002**: Hệ thống MUST tiếp nhận tài liệu quy định đổi trả/hoàn tiền của từng cửa hàng, chia nhỏ thành các đoạn tri thức (chunks) kèm biểu diễn vector 768 chiều và chỉ mục từ khóa để phục vụ tìm kiếm kết hợp (Hybrid Search).
- **FR-003**: Mọi truy vấn dữ liệu nghiệp vụ, tìm kiếm ngữ nghĩa/từ khóa và truy xuất bộ nhớ đệm MUST bắt buộc lọc theo `tenant_id` của yêu cầu đang xử lý để ngăn chặn tuyệt đối rò rỉ dữ liệu chéo giữa các cửa hàng.
- **FR-004**: Kênh tiếp nhận khiếu nại MUST nhận đầy đủ các trường `event_id`, `tenant_id`, `customer_id`, `order_id`, và `message`.
- **FR-005**: Hệ thống MUST kiểm tra tính duy nhất của `event_id` trước khi tạo ticket; nếu `event_id` đã tồn tại, hệ thống MUST xác nhận đã tiếp nhận ngay lập tức mà không tạo bản ghi trùng lặp hoặc kích hoạt xử lý lại.
- **FR-006**: Đối với sự kiện hợp lệ chưa từng xử lý, hệ thống MUST tạo ticket ở trạng thái `PENDING`, đưa vào hàng đợi xử lý bất đồng bộ và phản hồi xác nhận tiếp nhận trong thời gian dưới 50 ms.
- **FR-007**: Trước khi gọi suy luận AI, trình xử lý MUST kiểm tra bộ nhớ đệm ngữ nghĩa theo đúng `tenant_id`; nếu phát hiện câu hỏi chính sách chung có độ tương đồng > 0,92, hệ thống MUST trả lời ngay với lượng token AI tiêu thụ bằng 0.
- **FR-008**: Khi không trúng bộ nhớ đệm, trình xử lý MUST truy vấn dữ liệu thực tế của đơn hàng (thông tin đơn hàng, danh sách sản phẩm trong đơn, ví khách hàng) từ kho dữ liệu làm căn cứ xác thực duy nhất (Ground Truth) và truy xuất Top 3 điều khoản chính sách liên quan nhất của cửa hàng bằng phương pháp kết hợp hạng (Reciprocal Rank Fusion - RRF giữa tìm kiếm ngữ nghĩa và tìm kiếm từ khóa).
- **FR-009**: Trình xử lý MUST phân tích ngữ cảnh để chọn có cấu trúc một trong 3 hành động nghiệp vụ:
  - Trả lời tư vấn cho khách hàng (`replyCustomer`) với nội dung phản hồi.
  - Hoàn tiền vào ví nội bộ (`issueWalletRefund`) với mã đơn hàng, số tiền và lý do.
  - Chuyển nhân viên xử lý (`escalateToHuman`) với lý do và mức độ rủi ro.
- **FR-010**: Trước khi thực thi hành động hoàn tiền vào ví nội bộ, tầng nghiệp vụ backend MUST thực thi bộ quy tắc bảo vệ cứng (Policy Engine): số tiền hoàn `<= 200.000 VND`, trạng thái đơn hàng là `DELIVERED`, và tổng giá trị đơn hàng `>=` số tiền hoàn; nếu vi phạm bất kỳ điều kiện nào, hệ thống MUST từ chối thực thi hoàn tiền và chuyển trạng thái ticket sang `NEEDS_HUMAN_APPROVAL`.
- **FR-011**: Khi lệnh hoàn tiền được phép thực thi (tự động hoặc được nhân viên phê duyệt), hệ thống MUST thực hiện trong cùng một giao dịch nguyên tử (atomic transaction) cô lập chặt chẽ: cộng số dư bảng ví khách hàng, ghi lịch sử giao dịch ví, cập nhật trạng thái ticket thành `RESOLVED`, ghi nhận vào nhật ký kiểm toán và ghi sự kiện thông báo vào bảng outbox.
- **FR-012**: Hệ thống MUST cấu hình hàng đợi xử lý tự động thử lại tối đa 3 lần theo chiến lược giãn cách tăng dần (exponential backoff); khi tác vụ thất bại đủ 3 lần, hệ thống MUST chuyển tác vụ vào hàng đợi lỗi (DLQ).
- **FR-013**: Hệ thống MUST chạy tác vụ định kỳ mỗi 2 phút để phát hiện các ticket đang ở trạng thái `PROCESSING` quá 3 phút và tự động đưa về trạng thái chờ xử lý lại hoặc chuyển vào hàng đợi lỗi nếu đã vượt quá giới hạn thử lại.
- **FR-014**: Hệ thống MUST ghi lại đầy đủ thông tin kiểm toán cho mỗi bước xử lý và mỗi lần gọi AI, bao gồm mức tiêu thụ token, độ trễ xử lý, phiên bản prompt, ngữ cảnh chính sách đã truy xuất, quyết định hành động và kết quả kiểm tra chính sách.
- **FR-015**: Cổng web quản trị & thử nghiệm MUST cung cấp hai màn hình chức năng tối giản:
  - Màn hình Khung chat giả lập khách hàng cho phép chọn cửa hàng, chọn đơn hàng mẫu của cửa hàng đó, gửi khiếu nại trực tiếp và xem phản hồi.
  - Màn hình Bảng điều khiển vận hành hiển thị danh sách ticket ở trạng thái `NEEDS_HUMAN_APPROVAL` kèm thao tác Phê duyệt (`Approve`) và Từ chối (`Reject`), danh sách các tác vụ nằm trong DLQ, và bảng thống kê tổng lượng token cùng độ trễ từ nhật ký kiểm toán.
- **FR-016**: Toàn bộ thao tác với kênh giao tiếp khách hàng và ví hoàn tiền MUST thông qua các giao diện trừu tượng độc lập với nhà cung cấp bên ngoài, mặc định sử dụng kênh chat giả lập nội bộ và ví hoàn tiền nội bộ.

### Key Entities *(include if feature involves data)*

- **Tenant**: Đại diện cho mỗi cửa hàng độc lập trên nền tảng (`tenant_id`, tên cửa hàng, cấu hình chính sách).
- **Policy Chunk**: Một đoạn tri thức trích từ quy định đổi trả/hoàn tiền thuộc một cửa hàng cụ thể, gồm nội dung văn bản, biểu diễn vector 768 chiều và dữ liệu phục vụ tìm kiếm từ khóa.
- **Order & Order Item**: Đơn hàng thực tế của khách hàng thuộc một cửa hàng (mã đơn, khách hàng, trạng thái như `DELIVERED`, tổng giá trị đơn hàng, danh sách sản phẩm).
- **Customer Wallet & Wallet Transaction**: Ví hoàn tiền nội bộ theo khách hàng/cửa hàng (số dư khả dụng) và sổ cái từng giao dịch cộng/trừ gắn với ticket hoặc đơn hàng.
- **Ticket**: Hồ sơ khiếu nại được tạo từ một sự kiện tiếp nhận duy nhất (`event_id`, tham chiếu cửa hàng, khách hàng, đơn hàng, nội dung khiếu nại, trạng thái vòng đời `PENDING` / `PROCESSING` / `NEEDS_HUMAN_APPROVAL` / `RESOLVED`, thời điểm bắt đầu xử lý và phản hồi cuối cùng).
- **Audit Log**: Nhật ký kiểm toán ghi nhận dấu vết ra quyết định, hành động đã chọn, kết quả kiểm tra chính sách, người phê duyệt (nếu có), cùng chỉ số vận hành AI (token tiêu thụ, độ trễ, phiên bản prompt, ngữ cảnh đã truy xuất).
- **Outbox Event**: Bản ghi sự kiện chờ phát hành ra bên ngoài (như thông báo hoàn tiền/phản hồi cho khách hàng) được tạo đồng thời trong giao dịch hoàn tiền để đảm bảo đồng bộ tin cậy.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: 100% sự kiện khiếu nại hợp lệ mới được tiếp nhận và phản hồi xác nhận trong thời gian dưới 50 ms ở điều kiện tải chuẩn.
- **SC-002**: 100% sự kiện gửi trùng lặp cùng `event_id` được nhận diện và bỏ qua xử lý trùng lặp, đảm bảo 0 trường hợp tạo ticket trùng hoặc cộng tiền ví hai lần.
- **SC-003**: 100% truy vấn dữ liệu đơn hàng, ví, tài liệu chính sách và bộ nhớ đệm chỉ trả về dữ liệu của đúng `tenant_id` yêu cầu, không phát sinh rò rỉ dữ liệu liên cửa hàng trong các bài kiểm tra cô lập.
- **SC-004**: 100% yêu cầu hoàn tiền vượt 200.000 VND, không ở trạng thái `DELIVERED`, hoặc vượt quá tổng giá trị đơn hàng đều bị chặn tự động và chuyển sang trạng thái `NEEDS_HUMAN_APPROVAL`.
- **SC-005**: 100% câu hỏi chính sách chung lặp lại có độ tương đồng ngữ nghĩa > 0,92 với câu hỏi đã lưu trong bộ nhớ đệm của cùng cửa hàng được phản hồi với 0 token AI tiêu thụ.
- **SC-006**: 100% giao dịch hoàn tiền thành công ghi nhận đồng bộ đủ cả 5 cập nhật (ví khách hàng, lịch sử giao dịch ví, trạng thái ticket `RESOLVED`, nhật ký kiểm toán, và bản ghi outbox) hoặc không cập nhật bất kỳ thành phần nào nếu giao dịch thất bại.
- **SC-007**: 100% ticket bị treo ở trạng thái `PROCESSING` quá 3 phút được phát hiện và xử lý khôi phục trong vòng tối đa 5 phút kể từ lúc bị kẹt (nhờ chu kỳ quét mỗi 2 phút).
- **SC-008**: Nhân viên vận hành có thể thực hiện hoàn tất quy trình từ gửi khiếu nại mẫu đến phê duyệt/từ chối ca `NEEDS_HUMAN_APPROVAL`, kiểm tra DLQ và xem thống kê token/độ trễ trực tiếp trên cổng web mà không cần thao tác câu lệnh cơ sở dữ liệu thủ công.

## Assumptions

- Mỗi cửa hàng đã có sẵn dữ liệu mẫu (đơn hàng, sản phẩm, ví khách hàng và tài liệu chính sách đổi trả/hoàn tiền) được nạp sẵn hoặc cung cấp qua quy trình nhập tài liệu nội bộ để phục vụ vận hành và trình diễn.
- Bộ nhớ đệm ngữ nghĩa chỉ lưu và áp dụng cho các câu hỏi tư vấn chính sách chung (`replyCustomer` không phụ thuộc trạng thái đơn hàng cụ thể), nhằm tránh trả lời sai cho các khiếu nại gắn với giao dịch/hoàn tiền của từng đơn hàng riêng biệt.
- Khi nhân viên vận hành nhấn Phê duyệt (`Approve`) trên một ticket ở trạng thái `NEEDS_HUMAN_APPROVAL`, nhân viên có thẩm quyền xác nhận khoản hoàn tiền cho yêu cầu đó (áp dụng cùng quy trình giao dịch ví nguyên tử và outbox); khi nhấn Từ chối (`Reject`), ticket được đóng ở trạng thái `RESOLVED` với trạng thái từ chối và thông báo kết quả cho khách hàng.
- Giao diện Admin & Demo Portal phục vụ mục đích thử nghiệm và vận hành nội bộ ở giai đoạn hiện tại, chưa yêu cầu tích hợp hệ thống đăng nhập/phân quyền doanh nghiệp bên ngoài.
- Các kênh giao tiếp khách hàng và cổng hoàn tiền thực tế (như Zalo, Messenger, cổng thanh toán bên ngoài) nằm ngoài phạm vi triển khai trực tiếp ở phiên bản này và được thay thế bằng kênh chat giả lập và ví nội bộ theo kiến trúc adapter.

