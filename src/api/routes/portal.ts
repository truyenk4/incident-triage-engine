import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { WebWidgetAdapter } from '../../adapters/channel.adapter.js';
import { pool } from '../../db/client.js';

// ── Schemas ──

const portalTenantsResponseSchema = z.object({
  tenants: z.array(
    z.object({
      id: z.string().uuid(),
      slug: z.string(),
      name: z.string(),
      policyVersion: z.number().int(),
      policies: z.array(
        z.object({
          id: z.string().uuid(),
          title: z.string(),
        }),
      ),
      orders: z.array(
        z.object({
          id: z.string().uuid(),
          orderCode: z.string(),
          customerId: z.string(),
          status: z.string(),
          totalAmount: z.number().int(),
          refundedAmount: z.number().int(),
        }),
      ),
    }),
  ),
});

const portalTicketParamsSchema = z.object({
  ticketId: z.string().uuid(),
});

const portalTicketQuerySchema = z.object({
  tenantId: z.string().uuid(),
});

const portalTicketResponseSchema = z.object({
  ticket: z.object({
    id: z.string().uuid(),
    eventId: z.string(),
    tenantId: z.string().uuid(),
    customerId: z.string(),
    orderId: z.string().uuid(),
    orderCode: z.string(),
    orderStatus: z.string(),
    totalAmount: z.number().int(),
    refundedAmount: z.number().int(),
    message: z.string(),
    status: z.string(),
    proposedAction: z.string().nullable(),
    proposedRefundAmount: z.number().int().nullable(),
    proposedReason: z.string().nullable(),
    resolutionNote: z.string().nullable(),
    walletBalance: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
  messages: z.array(
    z.object({
      externalMessageId: z.string(),
      eventType: z.string(),
      message: z.string(),
      refundAmount: z.number().int().optional(),
      sentAt: z.string(),
    }),
  ),
});

const errorResponseSchema = z.object({
  error: z.string(),
  message: z.string(),
});

// ── Route Registration ──

/**
 * Registers Demo Customer Chat Widget routes for browsing seeded tenants/orders
 * and polling ticket lifecycle + outbound `WebWidgetAdapter` messages.
 */
export function portalRoutes(fastify: FastifyInstance): Promise<void> {
  const typed = fastify.withTypeProvider<ZodTypeProvider>();
  const widgetAdapter = new WebWidgetAdapter();

  typed.get(
    '/api/v1/portal/tenants',
    {
      schema: {
        tags: ['Portal'],
        summary: 'List tenants, sample orders, and policy titles',
        response: {
          200: portalTenantsResponseSchema,
        },
      },
    },
    async (_request, reply) => {
      const [tenantsRes, policiesRes, ordersRes] = await Promise.all([
        pool.query<{
          id: string;
          slug: string;
          name: string;
          policy_version: number;
        }>('SELECT id, slug, name, policy_version FROM tenants ORDER BY name ASC'),
        pool.query<{
          id: string;
          tenant_id: string;
          title: string;
        }>('SELECT id, tenant_id, title FROM policy_documents ORDER BY chunk_index ASC'),
        pool.query<{
          id: string;
          tenant_id: string;
          order_code: string;
          customer_id: string;
          status: string;
          total_amount: string;
          refunded_amount: string;
        }>(
          'SELECT id, tenant_id, order_code, customer_id, status, total_amount, refunded_amount FROM orders ORDER BY order_code ASC',
        ),
      ]);

      const tenants = tenantsRes.rows.map((t) => ({
        id: t.id,
        slug: t.slug,
        name: t.name,
        policyVersion: t.policy_version,
        policies: policiesRes.rows
          .filter((p) => p.tenant_id === t.id)
          .map((p) => ({ id: p.id, title: p.title })),
        orders: ordersRes.rows
          .filter((o) => o.tenant_id === t.id)
          .map((o) => ({
            id: o.id,
            orderCode: o.order_code,
            customerId: o.customer_id,
            status: o.status,
            totalAmount: Number(o.total_amount),
            refundedAmount: Number(o.refunded_amount),
          })),
      }));

      return reply.code(200).send({ tenants });
    },
  );

  typed.get(
    '/api/v1/portal/tickets/:ticketId',
    {
      schema: {
        tags: ['Portal'],
        summary: 'Get ticket status, wallet balance, and WebWidgetAdapter messages',
        params: portalTicketParamsSchema,
        querystring: portalTicketQuerySchema,
        response: {
          200: portalTicketResponseSchema,
          404: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { ticketId } = request.params;
      const { tenantId } = request.query;

      const res = await pool.query<{
        id: string;
        event_id: string;
        tenant_id: string;
        customer_id: string;
        order_id: string;
        order_code: string;
        order_status: string;
        total_amount: string;
        refunded_amount: string;
        message: string;
        status: string;
        proposed_action: string | null;
        proposed_refund_amount: string | null;
        proposed_reason: string | null;
        resolution_note: string | null;
        wallet_balance: string | null;
        created_at: Date;
        updated_at: Date;
      }>(
        `SELECT t.id,
                t.event_id,
                t.tenant_id,
                t.customer_id,
                t.order_id,
                o.order_code,
                o.status AS order_status,
                o.total_amount,
                o.refunded_amount,
                t.message,
                t.status,
                t.proposed_action,
                t.proposed_refund_amount,
                t.proposed_reason,
                t.resolution_note,
                cw.balance AS wallet_balance,
                t.created_at,
                t.updated_at
         FROM tickets t
         INNER JOIN orders o ON o.id = t.order_id AND o.tenant_id = t.tenant_id
         LEFT JOIN customer_wallets cw ON cw.customer_id = t.customer_id AND cw.tenant_id = t.tenant_id
         WHERE t.id = $1 AND t.tenant_id = $2`,
        [ticketId, tenantId],
      );

      const row = res.rows[0];
      if (!row) {
        return reply.code(404).send({
          error: 'NOT_FOUND',
          message: 'Ticket not found for tenant',
        });
      }

      const widgetMessages = await widgetAdapter.getMessages(tenantId, ticketId);

      return reply.code(200).send({
        ticket: {
          id: row.id,
          eventId: row.event_id,
          tenantId: row.tenant_id,
          customerId: row.customer_id,
          orderId: row.order_id,
          orderCode: row.order_code,
          orderStatus: row.order_status,
          totalAmount: Number(row.total_amount),
          refundedAmount: Number(row.refunded_amount),
          message: row.message,
          status: row.status,
          proposedAction: row.proposed_action,
          proposedRefundAmount:
            row.proposed_refund_amount !== null
              ? Number(row.proposed_refund_amount)
              : null,
          proposedReason: row.proposed_reason,
          resolutionNote: row.resolution_note,
          walletBalance: Number(row.wallet_balance ?? 0),
          createdAt: row.created_at.toISOString(),
          updatedAt: row.updated_at.toISOString(),
        },
        messages: widgetMessages.map((m) => ({
          externalMessageId: m.externalMessageId,
          eventType: m.eventType,
          message: m.message,
          ...(m.refundAmount !== undefined ? { refundAmount: m.refundAmount } : {}),
          sentAt: m.sentAt,
        })),
      });
    },
  );

  return Promise.resolve();
}

