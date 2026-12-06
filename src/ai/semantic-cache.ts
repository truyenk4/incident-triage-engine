import type { Pool } from 'pg';
import { pool as defaultPool } from '../db/client.js';
import { toPgVectorLiteral } from './embeddings.js';

// ── Constants & Types ──

export const SEMANTIC_CACHE_THRESHOLD = 0.92;

export interface SemanticCacheHit {
  cacheId: string;
  answerText: string;
  similarity: number;
}

// ── Service Implementation ──

/**
 * PostgreSQL `pgvector` semantic cache scoped by `(tenant_id, policy_version)`.
 * Hits strictly when cosine similarity exceeds 0.92 so repeated general policy
 * questions resolve with 0 Gemini tokens.
 */
export class SemanticCacheService {
  private readonly dbPool: Pool;
  private readonly threshold: number;

  public constructor(
    dbPool: Pool = defaultPool,
    threshold = SEMANTIC_CACHE_THRESHOLD,
  ) {
    this.dbPool = dbPool;
    this.threshold = threshold;
  }

  public async findHit(
    tenantId: string,
    policyVersion: number,
    queryEmbedding: readonly number[],
  ): Promise<SemanticCacheHit | null> {
    const vectorLiteral = toPgVectorLiteral(queryEmbedding);

    const res = await this.dbPool.query<{
      id: string;
      answer_text: string;
      similarity: number;
    }>(
      `SELECT id,
              answer_text,
              (1 - (embedding <=> $3::vector(768)))::float8 AS similarity
       FROM semantic_cache
       WHERE tenant_id = $1
         AND policy_version = $2
         AND (expires_at IS NULL OR expires_at > NOW())
       ORDER BY embedding <=> $3::vector(768) ASC
       LIMIT 1`,
      [tenantId, policyVersion, vectorLiteral],
    );

    const match = res.rows[0];
    if (!match || match.similarity <= this.threshold) {
      return null;
    }

    await this.dbPool.query(
      `UPDATE semantic_cache
       SET hit_count = hit_count + 1
       WHERE id = $1 AND tenant_id = $2`,
      [match.id, tenantId],
    );

    return {
      cacheId: match.id,
      answerText: match.answer_text,
      similarity: match.similarity,
    };
  }

  public async store(params: {
    tenantId: string;
    policyVersion: number;
    queryText: string;
    queryEmbedding: readonly number[];
    answerText: string;
    ttlHours?: number;
  }): Promise<void> {
    const vectorLiteral = toPgVectorLiteral(params.queryEmbedding);
    const ttlHours = params.ttlHours ?? 24;

    await this.dbPool.query(
      `INSERT INTO semantic_cache
         (tenant_id, policy_version, query_text, embedding, answer_text, expires_at)
       VALUES ($1, $2, $3, $4::vector(768), $5, NOW() + make_interval(hours => $6))`,
      [
        params.tenantId,
        params.policyVersion,
        params.queryText,
        vectorLiteral,
        params.answerText,
        ttlHours,
      ],
    );
  }
}
