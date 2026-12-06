# Internal Interface, Adapter, Queue, and AI Tool Contracts

**Feature**: `001-multi-tenant-incident-triage` | **Date**: 2026-12-06

## 1. Adapter Pattern Contracts (Constitution Principle II)

### `ChannelAdapter`
```typescript
export interface OutboundChannelMessage {
  tenantId: string;
  ticketId: string;
  customerId: string;
  orderId: string;
  eventType: 'CUSTOMER_REPLY' | 'REFUND_CONFIRMED' | 'ESCALATED_NOTICE' | 'HUMAN_DECISION_NOTICE';
  message: string;
  refundAmount?: number;
}

export interface ChannelAdapter {
  readonly channelName: string;
  sendMessage(payload: OutboundChannelMessage): Promise<{ externalMessageId: string }>;
}
```
- **Default Implementation**: `WebWidgetAdapter` (`channelName = 'web-widget'`) stores outbound messages in Redis list / stream (`widget:messages:{tenantId}:{ticketId}`) and logs structured dispatch via Pino so the Demo Chat Widget displays replies with zero external paid services.

### `PaymentAdapter`
```typescript
export interface RefundExecutionRequest {
  tenantId: string;
  ticketId: string;
  orderId: string;
  customerId: string;
  amount: number; // integer VND
  reason: string;
  actor: string;
}

export interface RefundExecutionResult {
  walletTransactionId: string;
  newBalance: number;
}

export interface PaymentAdapter {
  readonly providerName: string;
  refund(
    tx: DbTransaction,
    request: RefundExecutionRequest,
  ): Promise<RefundExecutionResult>;
}
```
- **Default Implementation**: `InternalWalletAdapter` (`providerName = 'internal-wallet'`) executes within the caller's `SERIALIZABLE` DB transaction: locks `customer_wallets`, increments `balance`, inserts `wallet_transactions` with `idempotency_key = 'refund:' + ticketId`.

---

## 2. BullMQ Queue Contracts

### Queue: `ticket-triage`
- **Job Name**: `triage-ticket`
- **Job Options**:
  - `jobId`: `ticketId` (prevents duplicate enqueueing)
  - `attempts`: `3`
  - `backoff`: `{ type: 'exponential', delay: 2000 }` (2s -> 4s -> 8s)
  - `removeOnComplete`: `{ count: 500 }`
  - `removeOnFail`: `false` (or explicitly moved to `ticket-triage-dlq` upon final failure)

```typescript
export interface TicketTriageJobPayload {
  ticketId: string;
  eventId: string;
  tenantId: string;
  customerId: string;
  orderId: string;
}
```

### Queue: `ticket-triage-dlq`
- **Job Name**: `dlq-ticket`
- Receives exhausted jobs (after 3 failures) and stuck tickets exceeding max retries from the 2-minute watchdog cron.

```typescript
export interface TicketDlqPayload extends TicketTriageJobPayload {
  failedReason: string;
  attemptsMade: number;
  failedAt: string;
  source: 'worker-exhausted' | 'stuck-watchdog';
}
```

---

## 3. Gemini `@google/genai` Function Declarations (`gemini-3.8-flash`)

Configured with `toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.ANY } }`:

1. **`replyCustomer`**
   - Parameters (Zod & OpenAPI `Type.OBJECT`):
     - `message`: `STRING` (required) — Helpful, policy-grounded response in Vietnamese/customer language.
     - `isGeneralPolicyQuestion`: `BOOLEAN` (required) — `true` only when answer is strictly general policy (eligible for PostgreSQL `semantic_cache`); `false` if tied to specific order status/items.
2. **`issueWalletRefund`**
   - Parameters:
     - `orderId`: `STRING` (required) — UUID of the Ground Truth order from context.
     - `amount`: `INTEGER` (required, `> 0`) — Refund amount in VND.
     - `reason`: `STRING` (required) — Policy clause & rationale supporting the refund.
   - **Mandatory Backend Gate**: Never executes directly; passes through `PolicyEngine.evaluateRefund(order, amount)` (`amount <= 200_000`, `order.status === 'DELIVERED'`, `order.totalAmount - order.refundedAmount >= amount`).
3. **`escalateToHuman`**
   - Parameters:
     - `reason`: `STRING` (required) — Why automated handling cannot resolve safely.
     - `riskLevel`: `STRING` (required, enum: `LOW` | `MEDIUM` | `HIGH`).

