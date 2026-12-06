import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { db, pool } from '../../db/client.js';
import { tickets } from '../../db/schema.js';
import { redis, ticketTriageQueue } from '../../queue/queues.js';

// ── Constants & Schemas ──

const IDEMPOTENCY_TTL_SECONDS = 86400;

export const webhookTicketBodySchema = z.object({
  event_id: z.string().min(1).max(128),
  tenant_id: z.string().uuid(),
  customer_id: z.string().min(1).max(128),
  order_id: z.string().uuid(),
  message: z.string().min(1).max(4000),
});

const webhookAcceptedResponseSchema = z.object({
  status: z.literal('accepted'),
  ticketId: z.string().uuid(),
  eventId: z.string(),
});

const webhookDuplicateResponseSchema = z.object({
  status: z.literal('duplicate'),
  eventId: z.string(),
  ticketId: z.string().uuid().optional(),
});

const webhookErrorResponseSchema = z.object({
  error: z.string(),
  message: z.string(),
});

function buildIdempotencyKey(eventId: string): string {
  return `idem:webhook:${eventId}`;
}

async function findExistingTicketId(eventId: string): Promise<string | undefined> {
  const rows = await db
    .select({ id: tickets.id })
    .from(tickets)
    .where(eq(tickets.eventId, eventId))
    .limit(1);
  return rows[0]?.id;
}

// ── Route Registration ──

/**
 * Registers `POST /api/v1/webhooks/tickets` with Redis SET NX EX fast-path
 * idempotency, DB UNIQUE(event_id) fallback, PENDING insert, and BullMQ enqueue.
 */
export function webhookRoutes(fastify: FastifyInstance): Promise<void> {
  const typed = fastify.withTypeProvider<ZodTypeProvider>();

  typed.post(
    '/api/v1/webhooks/tickets',
    {
      schema: {
        tags: ['Webhooks'],
        summary: 'Ingest customer complaint webhook asynchronously',
        description:
          'Validates payload via Zod, enforces Redis + PostgreSQL event_id idempotency, saves PENDING ticket, and dispatches to BullMQ ticket-triage.',
        body: webhookTicketBodySchema,
        response: {
          202: webhookAcceptedResponseSchema,
          200: webhookDuplicateResponseSchema,
          400: webhookErrorResponseSchema,
          500: webhookErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const body = request.body;
      const idemKey = buildIdempotencyKey(body.event_id);

      const acquired = await redis.set(
        idemKey,
        '1',
        'EX',
        IDEMPOTENCY_TTL_SECONDS,
        'NX',
      );

      if (acquired !== 'OK') {
        const existingId = await findExistingTicketId(body.event_id);
        request.log.info(
          { eventId: body.event_id, ticketId: existingId, source: 'redis' },
          'Duplicate webhook event skipped via Redis idempotency',
        );
        return reply.code(200).send(
          existingId
            ? { status: 'duplicate', eventId: body.event_id, ticketId: existingId }
            : { status: 'duplicate', eventId: body.event_id },
        );
      }

      // Single atomic roundtrip: enforce tenant-scoped order existence and UNIQUE(event_id).
      const inserted = await pool.query<{ id: string }>(
        `INSERT INTO tickets (event_id, tenant_id, customer_id, order_id, message, status)
         SELECT $1, o.tenant_id, $2, o.id, $3, 'PENDING'
         FROM orders o
         WHERE o.id = $4 AND o.tenant_id = $5
         ON CONFLICT (event_id) DO NOTHING
         RETURNING id`,
        [body.event_id, body.customer_id, body.message, body.order_id, body.tenant_id],
      );

      const ticketId = inserted.rows[0]?.id;
      if (!ticketId) {
        const existingId = await findExistingTicketId(body.event_id);
        if (existingId) {
          await redis.set(idemKey, '1', 'EX', IDEMPOTENCY_TTL_SECONDS);
          request.log.info(
            { eventId: body.event_id, ticketId: existingId, source: 'postgres' },
            'Duplicate webhook event skipped via DB unique constraint',
          );
          return reply.code(200).send({
            status: 'duplicate',
            eventId: body.event_id,
            ticketId: existingId,
          });
        }

        await redis.del(idemKey);
        request.log.warn(
          { eventId: body.event_id, tenantId: body.tenant_id, orderId: body.order_id },
          'Rejected webhook due to unknown tenant or order reference',
        );
        return reply.code(400).send({
          error: 'INVALID_REFERENCE',
          message: 'Unknown tenant or order reference',
        });
      }

      try {
        await ticketTriageQueue.add(
          'triage-ticket',
          {
            ticketId,
            eventId: body.event_id,
            tenantId: body.tenant_id,
            customerId: body.customer_id,
            orderId: body.order_id,
          },
          { jobId: ticketId },
        );
      } catch (err) {
        await pool.query('DELETE FROM tickets WHERE id = $1', [ticketId]);
        await redis.del(idemKey);
        request.log.error(
          { err, ticketId, eventId: body.event_id },
          'Failed to enqueue ticket-triage job; rolled back intake',
        );
        return reply.code(500).send({
          error: 'QUEUE_ERROR',
          message: 'Failed to enqueue ticket for triage',
        });
      }

      request.log.info(
        { ticketId, eventId: body.event_id, tenantId: body.tenant_id },
        'Accepted webhook ticket and queued for triage',
      );

      return reply.code(202).send({
        status: 'accepted',
        ticketId,
        eventId: body.event_id,
      });
    },
  );

  return Promise.resolve();
}

