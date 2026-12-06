import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { pool } from '../../db/client.js';
import { RefundService } from '../../domain/refund-service.js';
import { ticketTriageDlq } from '../../queue/queues.js';

// ── Schemas ──

const optionalTenantQuerySchema = z.object({
  tenantId: z.string().uuid().optional(),
});

const ticketParamsSchema = z.object({
  ticketId: z.string().uuid(),
});

const approveBodySchema = z.object({
  tenantId: z.string().uuid(),
  reviewerId: z.string().min(1).max(128),
  overrideAmount: z.coerce.number().int().positive().optional(),
  note: z.string().max(1000).optional(),
});

const rejectBodySchema = z.object({
  tenantId: z.string().uuid(),
  reviewerId: z.string().min(1).max(128),
  reason: z.string().min(1).max(1000),
});

const errorResponseSchema = z.object({
  error: z.string(),
  message: z.string(),
});

// ── Route Registration ──

/**
 * Registers Ops & Human-in-the-Loop Dashboard endpoints: approvals queue,
 * Approve (sharing `RefundService` with Worker), Reject, DLQ inspection, and
 * `ai_audit_logs` telemetry aggregations.
 */
export function opsRoutes(fastify: FastifyInstance): Promise<void> {
  const typed = fastify.withTypeProvider<ZodTypeProvider>();
  const refundService = new RefundService(pool);

  typed.get(
    '/api/v1/ops/approvals',
    {
      schema: {
        tags: ['Ops'],
        summary: 'List tickets in NEEDS_HUMAN_APPROVAL status',
        querystring: optionalTenantQuerySchema,
      },
    },
    async (request, reply) => {
      const { tenantId } = request.query;
      const params: unknown[] = [];
      let filterSql = '';
      if (tenantId) {
        params.push(tenantId);
        filterSql = 'AND t.tenant_id = $1';
      }

      const res = await pool.query<{
        id: string;
        event_id: string;
        tenant_id: string;
        tenant_name: string;
        customer_id: string;
        order_id: string;
        order_code: string;
        order_status: string;
        total_amount: string;
        refunded_amount: string;
        message: string;
        proposed_action: string | null;
        proposed_refund_amount: string | null;
        proposed_reason: string | null;
        created_at: Date;
      }>(
        `SELECT t.id,
                t.event_id,
                t.tenant_id,
                tn.name AS tenant_name,
                t.customer_id,
                t.order_id,
                o.order_code,
                o.status AS order_status,
                o.total_amount,
                o.refunded_amount,
                t.message,
                t.proposed_action,
                t.proposed_refund_amount,
                t.proposed_reason,
                t.created_at
         FROM tickets t
         INNER JOIN tenants tn ON tn.id = t.tenant_id
         INNER JOIN orders o ON o.id = t.order_id AND o.tenant_id = t.tenant_id
         WHERE t.status = 'NEEDS_HUMAN_APPROVAL'
           ${filterSql}
         ORDER BY t.created_at DESC
         LIMIT 50`,
        params,
      );

      return reply.code(200).send({
        approvals: res.rows.map((r) => ({
          id: r.id,
          eventId: r.event_id,
          tenantId: r.tenant_id,
          tenantName: r.tenant_name,
          customerId: r.customer_id,
          orderId: r.order_id,
          orderCode: r.order_code,
          orderStatus: r.order_status,
          totalAmount: Number(r.total_amount),
          refundedAmount: Number(r.refunded_amount),
          message: r.message,
          proposedAction: r.proposed_action,
          proposedRefundAmount:
            r.proposed_refund_amount !== null
              ? Number(r.proposed_refund_amount)
              : null,
          proposedReason: r.proposed_reason,
          createdAt: r.created_at.toISOString(),
        })),
      });
    },
  );

  typed.post(
    '/api/v1/ops/tickets/:ticketId/approve',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Human operator approves refund atomically via shared RefundService',
        params: ticketParamsSchema,
        body: approveBodySchema,
        response: {
          200: z.object({
            status: z.literal('approved'),
            ticketId: z.string().uuid(),
            walletTransactionId: z.string().uuid(),
            newBalance: z.number().int(),
            remainingRefundable: z.number().int(),
          }),
          400: errorResponseSchema,
          404: errorResponseSchema,
          409: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { ticketId } = request.params;
      const body = request.body;

      const ticketRes = await pool.query<{
        id: string;
        customer_id: string;
        order_id: string;
        status: string;
        proposed_refund_amount: string | null;
        proposed_reason: string | null;
      }>(
        `SELECT id, customer_id, order_id, status, proposed_refund_amount, proposed_reason
         FROM tickets
         WHERE id = $1 AND tenant_id = $2`,
        [ticketId, body.tenantId],
      );

      const ticket = ticketRes.rows[0];
      if (!ticket) {
        return reply.code(404).send({
          error: 'NOT_FOUND',
          message: 'Ticket not found for tenant',
        });
      }

      if (ticket.status !== 'NEEDS_HUMAN_APPROVAL') {
        return reply.code(409).send({
          error: 'INVALID_STATUS',
          message: `Ticket status is ${ticket.status}, expected NEEDS_HUMAN_APPROVAL`,
        });
      }

      const amount =
        body.overrideAmount ??
        (ticket.proposed_refund_amount !== null
          ? Number(ticket.proposed_refund_amount)
          : 0);

      if (!Number.isInteger(amount) || amount <= 0) {
        return reply.code(400).send({
          error: 'INVALID_AMOUNT',
          message: 'Positive refund amount or overrideAmount is required for approval',
        });
      }

      const reason =
        body.note?.trim() ||
        ticket.proposed_reason ||
        `Approved manually by ${body.reviewerId}`;

      const result = await refundService.executeRefund({
        tenantId: body.tenantId,
        ticketId: ticket.id,
        orderId: ticket.order_id,
        customerId: ticket.customer_id,
        amount,
        reason,
        mode: 'human-approved',
        actor: body.reviewerId,
      });

      if (!result.executed) {
        return reply.code(409).send({
          error: result.verdict,
          message: result.reason,
        });
      }

      request.log.info(
        {
          ticketId,
          tenantId: body.tenantId,
          reviewerId: body.reviewerId,
          amount,
          newBalance: result.newBalance,
        },
        'Ops human approval executed atomic refund',
      );

      return reply.code(200).send({
        status: 'approved',
        ticketId,
        walletTransactionId: result.walletTransactionId,
        newBalance: result.newBalance,
        remainingRefundable: result.remainingRefundable,
      });
    },
  );

  typed.post(
    '/api/v1/ops/tickets/:ticketId/reject',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Human operator rejects NEEDS_HUMAN_APPROVAL ticket',
        params: ticketParamsSchema,
        body: rejectBodySchema,
        response: {
          200: z.object({
            status: z.literal('rejected'),
            ticketId: z.string().uuid(),
          }),
          404: errorResponseSchema,
          409: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { ticketId } = request.params;
      const body = request.body;
      const client = await pool.connect();

      try {
        await client.query('BEGIN');
        const ticketRes = await client.query<{
          id: string;
          customer_id: string;
          order_id: string;
          status: string;
        }>(
          `SELECT id, customer_id, order_id, status
           FROM tickets
           WHERE id = $1 AND tenant_id = $2
           FOR UPDATE`,
          [ticketId, body.tenantId],
        );

        const ticket = ticketRes.rows[0];
        if (!ticket) {
          await client.query('ROLLBACK');
          return await reply.code(404).send({
            error: 'NOT_FOUND',
            message: 'Ticket not found for tenant',
          });
        }

        if (ticket.status !== 'NEEDS_HUMAN_APPROVAL') {
          await client.query('ROLLBACK');
          return await reply.code(409).send({
            error: 'INVALID_STATUS',
            message: `Ticket status is ${ticket.status}, expected NEEDS_HUMAN_APPROVAL`,
          });
        }

        const rejectionMessage = `Yêu cầu hoàn tiền đã bị từ chối bởi nhân viên hỗ trợ. Lý do: ${body.reason}`;

        await client.query(
          `UPDATE tickets
           SET status = 'RESOLVED',
               resolution_note = $1,
               resolved_at = NOW(),
               updated_at = NOW()
           WHERE id = $2 AND tenant_id = $3`,
          [rejectionMessage, ticketId, body.tenantId],
        );

        await client.query(
          `INSERT INTO ai_audit_logs
             (tenant_id, ticket_id, event_type, policy_verdict, tool_args, actor)
           VALUES ($1, $2, 'HUMAN_REJECTED', 'N/A', $3::jsonb, $4)`,
          [
            body.tenantId,
            ticketId,
            JSON.stringify({ reason: body.reason }),
            body.reviewerId,
          ],
        );

        await client.query(
          `INSERT INTO outbox_events
             (tenant_id, ticket_id, event_type, channel, payload, status)
           VALUES ($1, $2, 'HUMAN_DECISION_NOTICE', 'web-widget', $3::jsonb, 'PENDING')`,
          [
            body.tenantId,
            ticketId,
            JSON.stringify({
              customerId: ticket.customer_id,
              orderId: ticket.order_id,
              message: rejectionMessage,
            }),
          ],
        );

        await client.query('COMMIT');
        request.log.info(
          { ticketId, tenantId: body.tenantId, reviewerId: body.reviewerId },
          'Ops human rejection recorded',
        );

        return await reply.code(200).send({
          status: 'rejected',
          ticketId,
        });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  typed.get(
    '/api/v1/ops/dlq',
    {
      schema: {
        tags: ['Ops'],
        summary: 'List jobs currently in ticket-triage-dlq',
      },
    },
    async (_request, reply) => {
    const jobs = await ticketTriageDlq.getJobs(
      ['waiting', 'delayed', 'failed', 'completed'],
      0,
      50,
    );

    return reply.code(200).send({
      jobs: jobs.map((job) => ({
        jobId: job.id ?? '',
        ticketId: job.data.ticketId,
        eventId: job.data.eventId,
        tenantId: job.data.tenantId,
        customerId: job.data.customerId,
        orderId: job.data.orderId,
        failedReason: job.data.failedReason,
        attemptsMade: job.data.attemptsMade,
        failedAt: job.data.failedAt,
        source: job.data.source,
      })),
    });
  });

  typed.get(
    '/api/v1/ops/metrics',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Aggregate token usage, latency, and cache-hit metrics from ai_audit_logs',
        querystring: optionalTenantQuerySchema,
      },
    },
    async (request, reply) => {
      const { tenantId } = request.query;
      const params: unknown[] = [];
      let whereClause = '';
      if (tenantId) {
        params.push(tenantId);
        whereClause = 'WHERE tenant_id = $1';
      }

      const [aggRes, recentRes] = await Promise.all([
        pool.query<{
          total_events: string;
          total_prompt_tokens: string;
          total_completion_tokens: string;
          total_tokens: string;
          avg_latency_ms: string;
          cache_hits: string;
          policy_blocks: string;
          auto_refunds: string;
          human_approvals: string;
          human_rejections: string;
        }>(
          `SELECT COUNT(*)::text AS total_events,
                  COALESCE(SUM(prompt_tokens), 0)::text AS total_prompt_tokens,
                  COALESCE(SUM(completion_tokens), 0)::text AS total_completion_tokens,
                  COALESCE(SUM(total_tokens), 0)::text AS total_tokens,
                  COALESCE(ROUND(AVG(latency_ms)), 0)::text AS avg_latency_ms,
                  COUNT(*) FILTER (WHERE event_type = 'CACHE_HIT')::text AS cache_hits,
                  COUNT(*) FILTER (WHERE event_type = 'POLICY_BLOCK')::text AS policy_blocks,
                  COUNT(*) FILTER (WHERE event_type = 'REFUND_EXECUTED')::text AS auto_refunds,
                  COUNT(*) FILTER (WHERE event_type = 'HUMAN_APPROVED')::text AS human_approvals,
                  COUNT(*) FILTER (WHERE event_type = 'HUMAN_REJECTED')::text AS human_rejections
           FROM ai_audit_logs
           ${whereClause}`,
          params,
        ),
        pool.query<{
          id: string;
          ticket_id: string;
          tenant_id: string;
          event_type: string;
          model_name: string | null;
          tool_name: string | null;
          policy_verdict: string;
          total_tokens: number;
          latency_ms: number;
          actor: string;
          created_at: Date;
        }>(
          `SELECT id, ticket_id, tenant_id, event_type, model_name, tool_name,
                  policy_verdict, total_tokens, latency_ms, actor, created_at
           FROM ai_audit_logs
           ${whereClause}
           ORDER BY created_at DESC
           LIMIT 20`,
          params,
        ),
      ]);

      const agg = aggRes.rows[0];
      const totalEvents = Number(agg?.total_events ?? 0);
      const cacheHits = Number(agg?.cache_hits ?? 0);

      return reply.code(200).send({
        summary: {
          totalEvents,
          totalPromptTokens: Number(agg?.total_prompt_tokens ?? 0),
          totalCompletionTokens: Number(agg?.total_completion_tokens ?? 0),
          totalTokens: Number(agg?.total_tokens ?? 0),
          avgLatencyMs: Number(agg?.avg_latency_ms ?? 0),
          cacheHits,
          cacheHitRate:
            totalEvents > 0 ? Number(((cacheHits / totalEvents) * 100).toFixed(1)) : 0,
          policyBlocks: Number(agg?.policy_blocks ?? 0),
          autoRefunds: Number(agg?.auto_refunds ?? 0),
          humanApprovals: Number(agg?.human_approvals ?? 0),
          humanRejections: Number(agg?.human_rejections ?? 0),
        },
        recentLogs: recentRes.rows.map((r) => ({
          id: r.id,
          ticketId: r.ticket_id,
          tenantId: r.tenant_id,
          eventType: r.event_type,
          modelName: r.model_name,
          toolName: r.tool_name,
          policyVerdict: r.policy_verdict,
          totalTokens: r.total_tokens,
          latencyMs: r.latency_ms,
          actor: r.actor,
          createdAt: r.created_at.toISOString(),
        })),
      });
    },
  );

  return Promise.resolve();
}
