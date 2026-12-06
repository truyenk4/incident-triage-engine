import type { Pool } from 'pg';
import { pool as defaultPool } from '../db/client.js';
import { toPgVectorLiteral } from './embeddings.js';

// ── Types ──

export interface PolicyChunkHit {
  id: string;
  title: string;
  content: string;
  rrfScore: number;
}

// ── Hybrid Search (RRF) ──

/**
 * Retrieves the top-K tenant policy chunks using Reciprocal Rank Fusion (RRF)
 * across `pgvector` cosine distance and PostgreSQL `tsvector` full-text rank.
 * Both CTEs filter strictly by `tenant_id` to prevent cross-tenant leakage.
 */
export class HybridSearchService {
  private readonly dbPool: Pool;

  public constructor(dbPool: Pool = defaultPool) {
    this.dbPool = dbPool;
  }

  public async searchPolicies(
    tenantId: string,
    queryText: string,
    queryEmbedding: readonly number[],
    topK = 3,
  ): Promise<PolicyChunkHit[]> {
    const vectorLiteral = toPgVectorLiteral(queryEmbedding);
    const normalizedQuery = queryText.trim();

    const result = await this.dbPool.query<{
      id: string;
      title: string;
      content: string;
      rrf_score: number;
    }>(
      `WITH semantic_ranked AS (
         SELECT id, title, content,
                ROW_NUMBER() OVER (ORDER BY embedding <=> $2::vector(768) ASC) AS sem_rank
         FROM policy_documents
         WHERE tenant_id = $1
         ORDER BY embedding <=> $2::vector(768) ASC
         LIMIT 10
       ),
       keyword_ranked AS (
         SELECT id, title, content,
                ROW_NUMBER() OVER (
                  ORDER BY ts_rank_cd(search_vector, websearch_to_tsquery('simple', $3)) DESC
                ) AS kw_rank
         FROM policy_documents
         WHERE tenant_id = $1
           AND search_vector @@ websearch_to_tsquery('simple', $3)
         ORDER BY ts_rank_cd(search_vector, websearch_to_tsquery('simple', $3)) DESC
         LIMIT 10
       )
       SELECT
         COALESCE(s.id, k.id) AS id,
         COALESCE(s.title, k.title) AS title,
         COALESCE(s.content, k.content) AS content,
         (COALESCE(1.0 / (60 + s.sem_rank), 0) + COALESCE(1.0 / (60 + k.kw_rank), 0))::float8 AS rrf_score
       FROM semantic_ranked s
       FULL OUTER JOIN keyword_ranked k ON s.id = k.id
       ORDER BY rrf_score DESC
       LIMIT $4`,
      [tenantId, vectorLiteral, normalizedQuery, topK],
    );

    return result.rows.map((row) => ({
      id: row.id,
      title: row.title,
      content: row.content,
      rrfScore: row.rrf_score,
    }));
  }
}
