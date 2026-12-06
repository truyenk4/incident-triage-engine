import { GoogleGenAI } from '@google/genai';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { CircuitBreaker } from './circuit-breaker.js';

// ── Constants ──

export const EMBEDDING_DIMS = 768;

// ── Vector Helpers ──

export function buildDeterministicEmbedding(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMS).fill(0);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const idx = (code * 31 + i * 17) % EMBEDDING_DIMS;
    vector[idx] = (vector[idx] ?? 0) + ((code % 97) + 1) / 100;
  }

  let norm = 0;
  for (let i = 0; i < EMBEDDING_DIMS; i += 1) {
    const val = vector[i] ?? 0;
    norm += val * val;
  }
  const magnitude = Math.sqrt(norm) || 1;
  return vector.map((v) => Number((v / magnitude).toFixed(6)));
}

export function toPgVectorLiteral(values: readonly number[]): string {
  return `[${values.join(',')}]`;
}

// ── Embedding Service ──

export interface EmbeddingClientOptions {
  apiKey?: string | undefined;
  model?: string;
  breaker?: CircuitBreaker;
}

export class EmbeddingService {
  private readonly ai: GoogleGenAI | null;
  private readonly model: string;
  private readonly breaker: CircuitBreaker;
  private readonly log = logger.child({ service: 'EmbeddingService' });

  public constructor(options: EmbeddingClientOptions = {}) {
    const apiKey = options.apiKey ?? env.GEMINI_API_KEY;
    this.ai = apiKey ? new GoogleGenAI({ apiKey }) : null;
    this.model = options.model ?? env.GEMINI_EMBEDDING_MODEL;
    this.breaker =
      options.breaker ??
      new CircuitBreaker({
        name: 'gemini-embeddings',
        failureThreshold: 5,
        cooldownMs: 30_000,
        timeoutMs: 45_000,
      });
  }

  public async embedText(text: string): Promise<number[]> {
    if (!this.ai) {
      this.log.debug('GEMINI_API_KEY not configured; using deterministic 768-dim embedding');
      return buildDeterministicEmbedding(text);
    }

    const aiClient = this.ai;
    return this.breaker.execute(async () => {
      const response = await aiClient.models.embedContent({
        model: this.model,
        contents: text,
        config: { outputDimensionality: EMBEDDING_DIMS },
      });

      const values = response.embeddings?.[0]?.values;
      if (!values || values.length !== EMBEDDING_DIMS) {
        throw new Error(
          `Expected ${String(EMBEDDING_DIMS)}-dim embedding from Gemini, got ${String(values?.length ?? 0)}`,
        );
      }
      return values;
    });
  }
}

