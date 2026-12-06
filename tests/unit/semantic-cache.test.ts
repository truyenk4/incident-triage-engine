import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import {
  EMBEDDING_DIMS,
  EmbeddingService,
  buildDeterministicEmbedding,
} from '../../src/ai/embeddings.js';
import { SemanticCacheService } from '../../src/ai/semantic-cache.js';
import { pool } from '../../src/db/client.js';
import { TriageProcessor } from '../../src/worker/triage-processor.js';

const TENANT_SHOE_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_TECH_ID = '22222222-2222-4222-8222-222222222222';
const ORDER_SHOE_ID = '33331111-1111-4111-8111-111111111101';

describe('PostgreSQL SemanticCacheService (> 0.92) & 0-token worker hit', () => {
  const cacheService = new SemanticCacheService(pool);
  const createdTicketIds: string[] = [];
  const createdCacheQueries: string[] = [];

  afterAll(async () => {
    if (createdTicketIds.length > 0) {
      await pool.query('DELETE FROM outbox_events WHERE ticket_id = ANY($1::uuid[])', [
        createdTicketIds,
      ]);
      await pool.query('DELETE FROM ai_audit_logs WHERE ticket_id = ANY($1::uuid[])', [
        createdTicketIds,
      ]);
      await pool.query('DELETE FROM tickets WHERE id = ANY($1::uuid[])', [
        createdTicketIds,
      ]);
    }
    if (createdCacheQueries.length > 0) {
      await pool.query('DELETE FROM semantic_cache WHERE query_text = ANY($1::text[])', [
        createdCacheQueries,
      ]);
    }
    await pool.end();
  });

  it('enforces tenant isolation, policy_version matching, and > 0.92 threshold', async () => {
    const queryText = `Chính sách đổi size giày trong mấy ngày ${randomUUID()}?`;
    createdCacheQueries.push(queryText);

    const embedding = buildDeterministicEmbedding(queryText);
    const answerText = 'Shop hỗ trợ đổi size trong vòng 7 ngày kể từ khi nhận hàng.';

    await cacheService.store({
      tenantId: TENANT_SHOE_ID,
      policyVersion: 1,
      queryText,
      queryEmbedding: embedding,
      answerText,
    });

    // Same tenant & version, identical vector -> hit
    const hit = await cacheService.findHit(TENANT_SHOE_ID, 1, embedding);
    expect(hit).not.toBeNull();
    expect(hit?.answerText).toBe(answerText);
    expect(hit?.similarity).toBeGreaterThan(0.92);

    // Different tenant -> miss
    const crossTenantMiss = await cacheService.findHit(TENANT_TECH_ID, 1, embedding);
    expect(crossTenantMiss).toBeNull();

    // Newer policy_version -> miss
    const staleVersionMiss = await cacheService.findHit(TENANT_SHOE_ID, 2, embedding);
    expect(staleVersionMiss).toBeNull();

    // Orthogonal vector -> miss
    const orthogonal = new Array<number>(EMBEDDING_DIMS).fill(0);
    orthogonal[0] = 1;
    const dissimilarMiss = await cacheService.findHit(TENANT_SHOE_ID, 1, orthogonal);
    expect(dissimilarMiss).toBeNull();
  });

  it('resolves ticket immediately with total_tokens = 0 and outbox_events on cache hit', async () => {
    const question = `Hỏi nhanh điều kiện đổi trả ${randomUUID()}`;
    createdCacheQueries.push(question);
    const fixedEmbedding = buildDeterministicEmbedding(question);

    await cacheService.store({
      tenantId: TENANT_SHOE_ID,
      policyVersion: 1,
      queryText: question,
      queryEmbedding: fixedEmbedding,
      answerText: 'Sản phẩm còn nguyên tem mác được đổi trong 7 ngày.',
    });

    const eventId = `evt-cache-${randomUUID()}`;
    const insertTicket = await pool.query<{ id: string }>(
      `INSERT INTO tickets (event_id, tenant_id, customer_id, order_id, message, status)
       VALUES ($1, $2, 'cust-shoe-01', $3, $4, 'PENDING')
       RETURNING id`,
      [eventId, TENANT_SHOE_ID, ORDER_SHOE_ID, question],
    );
    const ticketId = insertTicket.rows[0]?.id;
    if (!ticketId) {
      throw new Error('Failed to create test ticket');
    }
    createdTicketIds.push(ticketId);

    // Use offline deterministic embedder so test does not rely on live Gemini API.
    const offlineEmbedder = new EmbeddingService({ apiKey: '' });
    const processor = new TriageProcessor({
      dbPool: pool,
      embeddingService: offlineEmbedder,
      semanticCache: cacheService,
    });

    await processor.process({
      ticketId,
      eventId,
      tenantId: TENANT_SHOE_ID,
      customerId: 'cust-shoe-01',
      orderId: ORDER_SHOE_ID,
    });

    const ticketRes = await pool.query<{ status: string; resolution_note: string }>(
      'SELECT status, resolution_note FROM tickets WHERE id = $1',
      [ticketId],
    );
    expect(ticketRes.rows[0]?.status).toBe('RESOLVED');
    expect(ticketRes.rows[0]?.resolution_note).toBe(
      'Sản phẩm còn nguyên tem mác được đổi trong 7 ngày.',
    );

    const auditRes = await pool.query<{
      event_type: string;
      total_tokens: number;
      actor: string;
    }>(
      'SELECT event_type, total_tokens, actor FROM ai_audit_logs WHERE ticket_id = $1',
      [ticketId],
    );
    expect(auditRes.rowCount).toBe(1);
    expect(auditRes.rows[0]).toEqual({
      event_type: 'CACHE_HIT',
      total_tokens: 0,
      actor: 'semantic-cache',
    });

    const outboxRes = await pool.query<{ event_type: string; status: string }>(
      'SELECT event_type, status FROM outbox_events WHERE ticket_id = $1',
      [ticketId],
    );
    expect(outboxRes.rowCount).toBe(1);
    expect(outboxRes.rows[0]).toEqual({
      event_type: 'CUSTOMER_REPLY',
      status: 'PENDING',
    });
  });
});

