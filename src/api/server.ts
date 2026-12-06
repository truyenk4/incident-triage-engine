import fastifyCors from '@fastify/cors';
import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import { pathToFileURL } from 'node:url';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { pool } from '../db/client.js';
import { closeQueueResources, redis } from '../queue/queues.js';
import { opsRoutes } from './routes/ops.js';
import { portalRoutes } from './routes/portal.js';
import { webhookRoutes } from './routes/webhooks.js';

// ── Schemas ──

const healthResponseSchema = z.object({
  status: z.enum(['ok', 'degraded']),
  postgres: z.enum(['up', 'down']),
  redis: z.enum(['up', 'down']),
});

// ── Server Factory ──

export function buildApiServer(): FastifyInstance {
  const app = Fastify({
    loggerInstance: logger as unknown as FastifyBaseLogger,
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  const corsOrigin =
    env.CORS_ORIGIN === '*'
      ? true
      : env.CORS_ORIGIN.split(',')
          .map((item) => item.trim())
          .filter(Boolean);

  void app.register(fastifyCors, {
    origin: corsOrigin,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  void app.register(fastifySwagger, {
    openapi: {
      info: {
        title: 'Multi-Tenant Incident Triage & Action Engine API',
        description:
          'Async Webhook Intake, Customer Chat Simulator Portal, and Human-in-the-Loop Ops Control Plane',
        version: '1.0.0',
      },
      tags: [
        { name: 'System', description: 'Health and readiness checks' },
        { name: 'Webhooks', description: 'Idempotent ticket intake and BullMQ dispatch' },
        { name: 'Portal', description: 'Customer Chat Simulator endpoints' },
        { name: 'Ops', description: 'Human-in-the-loop approvals, DLQ, and AI Telemetry' },
      ],
    },
    transform: jsonSchemaTransform,
  });

  void app.register(fastifySwaggerUi, {
    routePrefix: '/docs',
  });

  void app.register((instance, _opts, done) => {
    const typed = instance.withTypeProvider<ZodTypeProvider>();

    typed.get(
      '/api/v1/health',
      {
        schema: {
          tags: ['System'],
          summary: 'Health check for api-server, PostgreSQL, and Redis',
          response: {
            200: healthResponseSchema,
            503: healthResponseSchema,
          },
        },
      },
      async (_request, reply) => {
        let pgUp = false;
        let redisUp = false;

        try {
          await pool.query('SELECT 1');
          pgUp = true;
        } catch {
          pgUp = false;
        }

        try {
          await redis.ping();
          redisUp = true;
        } catch {
          redisUp = false;
        }

        const healthy = pgUp && redisUp;
        return reply.code(healthy ? 200 : 503).send({
          status: healthy ? 'ok' : 'degraded',
          postgres: pgUp ? 'up' : 'down',
          redis: redisUp ? 'up' : 'down',
        });
      },
    );

    done();
  });

  void app.register(webhookRoutes);
  void app.register(portalRoutes);
  void app.register(opsRoutes);

  return app;
}

// ── Entrypoint ──

async function start(): Promise<void> {
  const app = buildApiServer();
  let stopEmbeddedWorker: (() => Promise<void>) | null = null;

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, 'Shutting down api-server');
    if (stopEmbeddedWorker) {
      await stopEmbeddedWorker();
    }
    await app.close();
    await closeQueueResources();
    await pool.end();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  const listenPort = env.PORT ?? env.API_PORT;
  await app.listen({ host: env.API_HOST, port: listenPort });
  logger.info(
    { host: env.API_HOST, port: listenPort },
    'api-server listening',
  );

  if (env.RUN_EMBEDDED_WORKER === 'true') {
    const { startWorkerRuntime } = await import('../worker/runner.js');
    stopEmbeddedWorker = await startWorkerRuntime();
    logger.info('Embedded worker started inside api-server (RUN_EMBEDDED_WORKER=true)');
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  start().catch((err: unknown) => {
    logger.error({ err }, 'api-server failed to start');
    process.exit(1);
  });
}

