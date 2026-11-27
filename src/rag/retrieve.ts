import { toSql } from 'pgvector';
import type { Pool } from '../db/client.js';

export interface RetrievedChunk {
  /** Chunk row id; identifies the same chunk across retrievers. */
  id: number;
  path: string;
  ord: number;
  content: string;
  /**
   * Higher is better. Its meaning depends on the retriever: cosine similarity (1 = identical
   * direction) for vector search, ts_rank_cd for keyword search, the RRF score for hybrid search.
   */
  score: number;
  /** 1-based rank in the vector results, if the chunk was in them (hybrid search only). */
  vectorRank?: number;
  /** 1-based rank in the keyword results, if the chunk was in them (hybrid search only). */
  keywordRank?: number;
}

/** Returns the `k` chunks closest to the query embedding, using the HNSW index. */
export async function retrieve(
  pool: Pool,
  queryEmbedding: number[],
  k: number,
): Promise<RetrievedChunk[]> {
  const { rows } = await pool.query<RetrievedChunk>(
    `SELECT c.id::int AS id, d.path, c.ord, c.content, 1 - (c.embedding <=> $1) AS score
     FROM chunks c
     JOIN documents d ON d.id = c.document_id
     ORDER BY c.embedding <=> $1
     LIMIT $2`,
    [toSql(queryEmbedding), k],
  );
  return rows;
}

/**
 * Turns free text into a tsquery string that matches chunks containing ANY of its words.
 * Only letters and digits survive, so user input can't inject tsquery operators (& | ! : * ...).
 * Returns null when no words remain.
 */
export function keywordQuery(text: string): string | null {
  const words = [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];
  return words.length > 0 ? words.join(' | ') : null;
}

/** Returns up to `k` chunks that share words with the question, best full-text match first (GIN index). */
export async function retrieveKeyword(
  pool: Pool,
  question: string,
  k: number,
): Promise<RetrievedChunk[]> {
  const query = keywordQuery(question);
  if (!query) return [];

  // 'english' stems words and drops stop words, so "What does E4 mean" searches for e4 | mean.
  const { rows } = await pool.query<RetrievedChunk>(
    `SELECT c.id::int AS id, d.path, c.ord, c.content, ts_rank_cd(c.tsv, q) AS score
     FROM chunks c
     JOIN documents d ON d.id = c.document_id,
          to_tsquery('english', $1) AS q
     WHERE c.tsv @@ q
     ORDER BY score DESC, c.id
     LIMIT $2`,
    [query, k],
  );
  return rows;
}

export interface RankedList {
  name: 'vector' | 'keyword';
  /** Best first. */
  chunks: RetrievedChunk[];
}

/** The constant from the RRF paper (Cormack et al., 2009). Larger values flatten the curve. */
export const RRF_K = 60;

/**
 * Reciprocal Rank Fusion: score(chunk) = Σ 1 / (rrfK + rank) over the lists it appears in.
 * It uses only ranks, so it can merge lists whose scores are on different scales (cosine
 * similarity vs ts_rank_cd). A chunk that ranks well in both lists beats one that tops only one.
 */
export function fuseRrf(lists: RankedList[], k: number, rrfK = RRF_K): RetrievedChunk[] {
  const fused = new Map<number, RetrievedChunk>();

  for (const { name, chunks } of lists) {
    for (const [i, chunk] of chunks.entries()) {
      const rank = i + 1;
      const entry = fused.get(chunk.id) ?? { ...chunk, score: 0 };
      entry.score += 1 / (rrfK + rank);
      entry[name === 'vector' ? 'vectorRank' : 'keywordRank'] = rank;
      fused.set(chunk.id, entry);
    }
  }

  // Ties (same score) keep a stable order: vector rank first, then chunk id.
  return [...fused.values()]
    .sort(
      (a, b) =>
        b.score - a.score || (a.vectorRank ?? Infinity) - (b.vectorRank ?? Infinity) || a.id - b.id,
    )
    .slice(0, k);
}

/** How many candidates each retriever contributes before fusion. */
export function candidateCount(k: number): number {
  return Math.max(4 * k, 20);
}

/** Hybrid search: vector and keyword retrieval in parallel, merged with RRF. */
export async function retrieveHybrid(
  pool: Pool,
  question: string,
  queryEmbedding: number[],
  k: number,
): Promise<RetrievedChunk[]> {
  const n = candidateCount(k);
  const [vector, keyword] = await Promise.all([
    retrieve(pool, queryEmbedding, n),
    retrieveKeyword(pool, question, n),
  ]);
  return fuseRrf(
    [
      { name: 'vector', chunks: vector },
      { name: 'keyword', chunks: keyword },
    ],
    k,
  );
}
