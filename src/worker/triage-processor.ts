import type { Pool } from 'pg';
import { EmbeddingService } from '../ai/embeddings.js';
import { HybridSearchService, type PolicyChunkHit } from '../ai/hybrid-search.js';
import { SemanticCacheService } from '../ai/semantic-cache.js';
import { TriageAgent, type OrderGroundTruth } from '../ai/triage-agent.js';
import { logger } from '../config/logger.js';
import { pool as defaultPool } from '../db/client.js';
import { RefundService } from '../domain/refund-service.js';
import { ticketTriageDlq, type TicketTriageJobPayload } from '../queue/queues.js';

// ── DLQ Helper ──

export async function moveTicketToDlq(
  dbPool: Pool,
  payload: TicketTriageJobPayload,
  failedReason: string,
  attemptsMade: number,
  source: 'worker-exhausted' | 'stuck-watchdog',
): Promise<void> {
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE tickets
       SET status = 'FAILED_DLQ',
           proposed_reason = $1,
           updated_at = NOW()
       WHERE id = $2 AND tenant_id = $3`,
      [failedReason, payload.ticketId, payload.tenantId],
    );
    await client.query(
      `INSERT INTO ai_audit_logs
         (tenant_id, ticket_id, event_type, policy_verdict, tool_args, actor)
       VALUES ($1, $2, 'DLQ_MOVED', 'N/A', $3::jsonb, $4)`,
      [
        payload.tenantId,
        payload.ticketId,
        JSON.stringify({ failedReason, attemptsMade, source }),
        source,
      ],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  await ticketTriageDlq.add('dlq-ticket', {
    ...payload,
    failedReason,
    attemptsMade,
    failedAt: new Date().toISOString(),
    source,
  });
}

// ── Worker Pipeline Processor ──

export interface TriageProcessorDeps {
  dbPool?: Pool;
  embeddingService?: EmbeddingService;
  semanticCache?: SemanticCacheService;
  hybridSearch?: HybridSearchService;
  triageAgent?: TriageAgent;
  refundService?: RefundService;
}

export class TriageProcessor {
  private readonly dbPool: Pool;
  private readonly embeddingService: EmbeddingService;
  private readonly semanticCache: SemanticCacheService;
  private readonly hybridSearch: HybridSearchService;
  private readonly triageAgent: TriageAgent;
  private readonly refundService: RefundService;
  private readonly log = logger.child({ component: 'TriageProcessor' });

  public constructor(deps: TriageProcessorDeps = {}) {
    this.dbPool = deps.dbPool ?? defaultPool;
    this.embeddingService = deps.embeddingService ?? new EmbeddingService();
    this.semanticCache = deps.semanticCache ?? new SemanticCacheService(this.dbPool);
    this.hybridSearch = deps.hybridSearch ?? new HybridSearchService(this.dbPool);
    this.triageAgent = deps.triageAgent ?? new TriageAgent();
    this.refundService = deps.refundService ?? new RefundService(this.dbPool);
  }

  public async process(payload: TicketTriageJobPayload): Promise<void> {
    const startedAt = performance.now();

    // Step 0: Claim ticket into PROCESSING
    const claimRes = await this.dbPool.query<{
      id: string;
      message: string;
      status: string;
    }>(
      `UPDATE tickets
       SET status = 'PROCESSING',
           processing_started_at = NOW(),
           updated_at = NOW()
       WHERE id = $1
         AND tenant_id = $2
         AND status IN ('PENDING', 'PROCESSING')
       RETURNING id, message, status`,
      [payload.ticketId, payload.tenantId],
    );

    const ticket = claimRes.rows[0];
    if (!ticket) {
      this.log.info(
        { ticketId: payload.ticketId, tenantId: payload.tenantId },
        'Ticket already finalized or missing; skipping job',
      );
      return;
    }

    const tenantRes = await this.dbPool.query<{
      id: string;
      name: string;
      policy_version: number;
    }>(
      `SELECT id, name, policy_version
       FROM tenants
       WHERE id = $1`,
      [payload.tenantId],
    );

    const tenant = tenantRes.rows[0];
    if (!tenant) {
      throw new Error(`Tenant ${payload.tenantId} not found`);
    }

    // Step 1: Embed query once & check PostgreSQL pgvector Semantic Cache (> 0.92)
    const queryEmbedding = await this.embeddingService.embedText(ticket.message);
    const cacheHit = await this.semanticCache.findHit(
      payload.tenantId,
      tenant.policy_version,
      queryEmbedding,
    );

    if (cacheHit) {
      const latencyMs = Math.round(performance.now() - startedAt);
      await this.resolveViaCacheHit(payload, cacheHit.answerText, cacheHit.similarity, latencyMs);
      this.log.info(
        {
          ticketId: payload.ticketId,
          tenantId: payload.tenantId,
          cacheId: cacheHit.cacheId,
          similarity: cacheHit.similarity,
          latencyMs,
        },
        'Resolved ticket via PostgreSQL semantic_cache (0 tokens)',
      );
      return;
    }

    // Step 2: Gather DB Ground Truth & Hybrid Search Top 3 policies (tenant-scoped)
    const orderGroundTruth = await this.loadOrderGroundTruth(
      payload.tenantId,
      payload.orderId,
      payload.customerId,
    );

    if (!orderGroundTruth) {
      await this.escalateTicket(
        payload,
        'Order record not found for tenant; cannot verify Ground Truth.',
        'HIGH',
        [],
        null,
      );
      return;
    }

    const retrievedPolicies = await this.hybridSearch.searchPolicies(
      payload.tenantId,
      ticket.message,
      queryEmbedding,
      3,
    );

    // Step 3: Call Gemini Agent via Circuit Breaker
    const aiResult = await this.triageAgent.decideAction({
      tenantName: tenant.name,
      customerMessage: ticket.message,
      orderGroundTruth,
      retrievedPolicies,
    });

    const retrievedContext = retrievedPolicies.map((p) => ({
      id: p.id,
      title: p.title,
      rrfScore: p.rrfScore,
    }));

    // Step 4 & 5: Execute tool safely through Backend Policy Engine & Transactional Outbox
    const { decision } = aiResult;

    if (decision.toolName === 'replyCustomer') {
      await this.resolveWithReply(
        payload,
        decision.args.message,
        retrievedContext,
        aiResult,
      );

      if (decision.args.isGeneralPolicyQuestion) {
        await this.semanticCache.store({
          tenantId: payload.tenantId,
          policyVersion: tenant.policy_version,
          queryText: ticket.message,
          queryEmbedding,
          answerText: decision.args.message,
        });
      }
      return;
    }

    if (decision.toolName === 'issueWalletRefund') {
      if (decision.args.orderId !== payload.orderId) {
        await this.escalateTicket(
          payload,
          'AI proposed refund for a different orderId than Ground Truth ticket order.',
          'HIGH',
          retrievedContext,
          aiResult,
        );
        return;
      }

      const refundResult = await this.refundService.executeRefund({
        tenantId: payload.tenantId,
        ticketId: payload.ticketId,
        orderId: payload.orderId,
        customerId: payload.customerId,
        amount: decision.args.amount,
        reason: decision.args.reason,
        mode: 'auto',
        actor: 'system',
        telemetry: {
          modelName: aiResult.modelName,
          promptVersion: aiResult.promptVersion,
          retrievedContext,
          toolName: decision.toolName,
          toolArgs: decision.args,
          promptTokens: aiResult.promptTokens,
          completionTokens: aiResult.completionTokens,
          totalTokens: aiResult.totalTokens,
          latencyMs: aiResult.latencyMs,
        },
      });

      if (!refundResult.executed) {
        await this.enqueueNoticeOutbox(
          payload,
          'ESCALATED_NOTICE',
          'Yêu cầu hoàn tiền của bạn đang được nhân viên vận hành kiểm tra và phê duyệt.',
        );
      }
      return;
    }

    await this.escalateTicket(
      payload,
      decision.args.reason,
      decision.args.riskLevel,
      retrievedContext,
      aiResult,
    );
  }

  private async loadOrderGroundTruth(
    tenantId: string,
    orderId: string,
    customerId: string,
  ): Promise<OrderGroundTruth | null> {
    const orderRes = await this.dbPool.query<{
      id: string;
      order_code: string;
      status: string;
      total_amount: string;
      refunded_amount: string;
      delivered_at: Date | null;
    }>(
      `SELECT id, order_code, status, total_amount, refunded_amount, delivered_at
       FROM orders
       WHERE id = $1 AND tenant_id = $2`,
      [orderId, tenantId],
    );

    const order = orderRes.rows[0];
    if (!order) {
      return null;
    }

    const itemsRes = await this.dbPool.query<{
      sku: string;
      product_name: string;
      quantity: number;
      unit_price: string;
    }>(
      `SELECT sku, product_name, quantity, unit_price
       FROM order_items
       WHERE order_id = $1 AND tenant_id = $2`,
      [orderId, tenantId],
    );

    const walletRes = await this.dbPool.query<{ balance: string }>(
      `SELECT balance
       FROM customer_wallets
       WHERE customer_id = $1 AND tenant_id = $2`,
      [customerId, tenantId],
    );

    return {
      id: order.id,
      orderCode: order.order_code,
      status: order.status,
      totalAmount: Number(order.total_amount),
      refundedAmount: Number(order.refunded_amount),
      deliveredAt: order.delivered_at ? order.delivered_at.toISOString() : null,
      items: itemsRes.rows.map((item) => ({
        sku: item.sku,
        productName: item.product_name,
        quantity: item.quantity,
        unitPrice: Number(item.unit_price),
      })),
      walletBalance: Number(walletRes.rows[0]?.balance ?? 0),
    };
  }

  private async resolveViaCacheHit(
    payload: TicketTriageJobPayload,
    answerText: string,
    similarity: number,
    latencyMs: number,
  ): Promise<void> {
    const client = await this.dbPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE tickets
         SET status = 'RESOLVED',
             proposed_action = 'replyCustomer',
             resolution_note = $1,
             resolved_at = NOW(),
             updated_at = NOW()
         WHERE id = $2 AND tenant_id = $3`,
        [answerText, payload.ticketId, payload.tenantId],
      );
      await client.query(
        `INSERT INTO ai_audit_logs (
           tenant_id, ticket_id, event_type, tool_name, tool_args,
           policy_verdict, prompt_tokens, completion_tokens, total_tokens,
           latency_ms, actor
         )
         VALUES ($1, $2, 'CACHE_HIT', 'replyCustomer', $3::jsonb, 'N/A', 0, 0, 0, $4, 'semantic-cache')`,
        [
          payload.tenantId,
          payload.ticketId,
          JSON.stringify({ similarity }),
          latencyMs,
        ],
      );
      await client.query(
        `INSERT INTO outbox_events (tenant_id, ticket_id, event_type, channel, payload, status)
         VALUES ($1, $2, 'CUSTOMER_REPLY', 'web-widget', $3::jsonb, 'PENDING')`,
        [
          payload.tenantId,
          payload.ticketId,
          JSON.stringify({
            customerId: payload.customerId,
            orderId: payload.orderId,
            message: answerText,
          }),
        ],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  private async resolveWithReply(
    payload: TicketTriageJobPayload,
    message: string,
    retrievedContext: Array<Pick<PolicyChunkHit, 'id' | 'title' | 'rrfScore'>>,
    aiResult: Awaited<ReturnType<TriageAgent['decideAction']>>,
  ): Promise<void> {
    const client = await this.dbPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE tickets
         SET status = 'RESOLVED',
             proposed_action = 'replyCustomer',
             resolution_note = $1,
             resolved_at = NOW(),
             updated_at = NOW()
         WHERE id = $2 AND tenant_id = $3`,
        [message, payload.ticketId, payload.tenantId],
      );
      await client.query(
        `INSERT INTO ai_audit_logs (
           tenant_id, ticket_id, event_type, model_name, prompt_version,
           retrieved_context, tool_name, tool_args, policy_verdict,
           prompt_tokens, completion_tokens, total_tokens, latency_ms, actor
         )
         VALUES ($1, $2, 'AI_DECISION', $3, $4, $5::jsonb, 'replyCustomer', $6::jsonb, 'N/A', $7, $8, $9, $10, 'system')`,
        [
          payload.tenantId,
          payload.ticketId,
          aiResult.modelName,
          aiResult.promptVersion,
          JSON.stringify(retrievedContext),
          JSON.stringify(aiResult.decision.args),
          aiResult.promptTokens,
          aiResult.completionTokens,
          aiResult.totalTokens,
          aiResult.latencyMs,
        ],
      );
      await client.query(
        `INSERT INTO outbox_events (tenant_id, ticket_id, event_type, channel, payload, status)
         VALUES ($1, $2, 'CUSTOMER_REPLY', 'web-widget', $3::jsonb, 'PENDING')`,
        [
          payload.tenantId,
          payload.ticketId,
          JSON.stringify({
            customerId: payload.customerId,
            orderId: payload.orderId,
            message,
          }),
        ],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  private async escalateTicket(
    payload: TicketTriageJobPayload,
    reason: string,
    riskLevel: 'LOW' | 'MEDIUM' | 'HIGH',
    retrievedContext: Array<Pick<PolicyChunkHit, 'id' | 'title' | 'rrfScore'>>,
    aiResult: Awaited<ReturnType<TriageAgent['decideAction']>> | null,
  ): Promise<void> {
    const noticeMessage =
      'Yêu cầu của bạn đã được chuyển đến bộ phận hỗ trợ để kiểm tra trực tiếp.';
    const client = await this.dbPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE tickets
         SET status = 'NEEDS_HUMAN_APPROVAL',
             proposed_action = 'escalateToHuman',
             proposed_reason = $1,
             updated_at = NOW()
         WHERE id = $2 AND tenant_id = $3`,
        [reason, payload.ticketId, payload.tenantId],
      );
      await client.query(
        `INSERT INTO ai_audit_logs (
           tenant_id, ticket_id, event_type, model_name, prompt_version,
           retrieved_context, tool_name, tool_args, policy_verdict,
           prompt_tokens, completion_tokens, total_tokens, latency_ms, actor
         )
         VALUES ($1, $2, 'AI_DECISION', $3, $4, $5::jsonb, 'escalateToHuman', $6::jsonb, 'N/A', $7, $8, $9, $10, 'system')`,
        [
          payload.tenantId,
          payload.ticketId,
          aiResult?.modelName ?? null,
          aiResult?.promptVersion ?? null,
          JSON.stringify(retrievedContext),
          JSON.stringify({ reason, riskLevel }),
          aiResult?.promptTokens ?? 0,
          aiResult?.completionTokens ?? 0,
          aiResult?.totalTokens ?? 0,
          aiResult?.latencyMs ?? 0,
        ],
      );
      await client.query(
        `INSERT INTO outbox_events (tenant_id, ticket_id, event_type, channel, payload, status)
         VALUES ($1, $2, 'ESCALATED_NOTICE', 'web-widget', $3::jsonb, 'PENDING')`,
        [
          payload.tenantId,
          payload.ticketId,
          JSON.stringify({
            customerId: payload.customerId,
            orderId: payload.orderId,
            message: noticeMessage,
          }),
        ],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  private async enqueueNoticeOutbox(
    payload: TicketTriageJobPayload,
    eventType: 'ESCALATED_NOTICE' | 'CUSTOMER_REPLY',
    message: string,
  ): Promise<void> {
    await this.dbPool.query(
      `INSERT INTO outbox_events (tenant_id, ticket_id, event_type, channel, payload, status)
       VALUES ($1, $2, $3, 'web-widget', $4::jsonb, 'PENDING')`,
      [
        payload.tenantId,
        payload.ticketId,
        eventType,
        JSON.stringify({
          customerId: payload.customerId,
          orderId: payload.orderId,
          message,
        }),
      ],
    );
  }
}

