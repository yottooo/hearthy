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
   * direction) for vector search, BM25 for keyword search, the RRF score for hybrid search.
   */
  score: number;
  /** 1-based rank in the vector results, if the chunk was in them. */
  vectorRank?: number;
  /** 1-based rank in the keyword results, if the chunk was in them. */
  keywordRank?: number;
}

/** How `ask` and `eval` find passages: embeddings, full-text search, or both fused with RRF. */
export const RETRIEVAL_MODES = ['vector', 'keyword', 'hybrid'] as const;
export type RetrievalMode = (typeof RETRIEVAL_MODES)[number];

export function isRetrievalMode(value: string): value is RetrievalMode {
  return (RETRIEVAL_MODES as readonly string[]).includes(value);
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
  return rows.map((row, i) => ({ ...row, vectorRank: i + 1 }));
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

/** BM25 term-frequency saturation: how quickly repeats of a word stop adding score. */
export const BM25_K1 = 1.2;
/** BM25 length normalisation: 0 ignores chunk length, 1 fully normalises by it. */
export const BM25_B = 0.75;

/**
 * Returns up to `k` chunks that share words with the question, ranked by BM25.
 *
 * Postgres's own ts_rank has no IDF, so a common word ("error", in 27 of 148 chunks) counted as
 * much as a rare one ("e5", in 1). BM25 weighs each word by its rarity (IDF), saturates repeated
 * words (k1) and normalises by chunk length (b), as Lucene and OpenSearch do.
 *
 * Simplifications: a chunk's length is its number of distinct words (`length(tsv)`), and the
 * corpus size and average length are computed per query, which is fine for a personal library.
 */
export async function retrieveKeyword(
  pool: Pool,
  question: string,
  k: number,
): Promise<RetrievedChunk[]> {
  const query = keywordQuery(question);
  if (!query) return [];

  // 'english' stems words and drops stop words, so "What does E4 mean" searches for e4 | mean.
  // $2 holds the same words, so the scored terms are stemmed exactly like the matched ones.
  const { rows } = await pool.query<RetrievedChunk>(
    `WITH terms AS (
       SELECT DISTINCT lexeme AS word FROM unnest(to_tsvector('english', $2))
     ),
     df AS (  -- chunks containing each word: one GIN index lookup per word
       SELECT word, (SELECT count(*) FROM chunks WHERE tsv @@ quote_literal(word)::tsquery) AS df
       FROM terms
     ),
     corpus AS (SELECT count(*)::float8 AS n, avg(length(tsv))::float8 AS avg_len FROM chunks)
     SELECT c.id::int AS id, d.path, c.ord, c.content,
            sum(ln(1 + (corpus.n - df.df + 0.5) / (df.df + 0.5))
                * t.tf * ($3::float8 + 1)
                / (t.tf + $3::float8 * (1 - $4::float8 + $4::float8 * length(c.tsv) / corpus.avg_len)))::float8 AS score
     FROM chunks c
     JOIN documents d ON d.id = c.document_id
     CROSS JOIN corpus
     CROSS JOIN LATERAL (
       SELECT lexeme, coalesce(array_length(positions, 1), 1) AS tf FROM unnest(c.tsv)
     ) t
     JOIN df ON df.word = t.lexeme
     WHERE c.tsv @@ to_tsquery('english', $1)
     GROUP BY c.id, d.path, c.ord, c.content
     ORDER BY score DESC, c.id
     LIMIT $5`,
    [query, query.replaceAll(' | ', ' '), BM25_K1, BM25_B, k],
  );
  return rows.map((row, i) => ({ ...row, keywordRank: i + 1 }));
}

export interface RankedList {
  name: 'vector' | 'keyword';
  /** Best first. */
  chunks: RetrievedChunk[];
  /** Multiplies this list's contributions; 1 by default. Lower it to trust the list less. */
  weight?: number;
}

/** The constant from the RRF paper (Cormack et al., 2009). Larger values flatten the curve. */
export const RRF_K = 60;

/**
 * Reciprocal Rank Fusion: score(chunk) = Σ weight / (rrfK + rank) over the lists it appears in.
 * It uses only ranks, so it can merge lists whose scores are on different scales (cosine
 * similarity vs BM25). A chunk that ranks well in both lists beats one that tops only one.
 */
export function fuseRrf(lists: RankedList[], k: number, rrfK = RRF_K): RetrievedChunk[] {
  const fused = new Map<number, RetrievedChunk>();

  for (const { name, chunks, weight = 1 } of lists) {
    for (const [i, chunk] of chunks.entries()) {
      const rank = i + 1;
      const entry = fused.get(chunk.id) ?? { ...chunk, score: 0 };
      entry.score += weight / (rrfK + rank);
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

/** Hybrid search: vector and keyword retrieval in parallel, merged with (weighted) RRF. */
export async function retrieveHybrid(
  pool: Pool,
  question: string,
  queryEmbedding: number[],
  k: number,
  keywordWeight = 1,
): Promise<RetrievedChunk[]> {
  const n = candidateCount(k);
  const [vector, keyword] = await Promise.all([
    retrieve(pool, queryEmbedding, n),
    retrieveKeyword(pool, question, n),
  ]);
  return fuseRrf(
    [
      { name: 'vector', chunks: vector },
      { name: 'keyword', chunks: keyword, weight: keywordWeight },
    ],
    k,
  );
}
