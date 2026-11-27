import type { Config } from '../config.js';
import { HearthyError } from '../errors.js';
import type { Pool } from './client.js';

interface SchemaMeta {
  embedModel: string;
  embedDim: number;
}

/** Added after the first release; its absence means the schema predates keyword search. */
const KEYWORD_INDEX = 'chunks_tsv_idx';

function schemaSql(embedDim: number): string {
  return `
    CREATE EXTENSION IF NOT EXISTS vector;

    CREATE TABLE IF NOT EXISTS hearthy_meta (
      key   text PRIMARY KEY,
      value text NOT NULL
    );

    CREATE TABLE IF NOT EXISTS documents (
      id          serial PRIMARY KEY,
      path        text NOT NULL UNIQUE,
      sha256      text NOT NULL,
      ingested_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS chunks (
      id          bigserial PRIMARY KEY,
      document_id integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      ord         integer NOT NULL,
      content     text NOT NULL,
      embedding   vector(${embedDim}) NOT NULL
    );

    CREATE INDEX IF NOT EXISTS chunks_document_id_idx ON chunks (document_id);
    CREATE INDEX IF NOT EXISTS chunks_embedding_idx ON chunks USING hnsw (embedding vector_cosine_ops);

    -- Full-text search for keyword retrieval. A generated column keeps it in step with content,
    -- and ALTER (not CREATE TABLE) upgrades databases created before keyword search existed.
    ALTER TABLE chunks ADD COLUMN IF NOT EXISTS
      tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED;
    CREATE INDEX IF NOT EXISTS ${KEYWORD_INDEX} ON chunks USING gin (tsv);
  `;
}

export interface MigrateResult {
  /** Documents deleted because the same file was also stored under an uppercase drive letter. */
  duplicatesRemoved: number;
}

/** Creates the schema and records which embedding model it was built for. Safe to re-run. */
export async function migrate(pool: Pool, config: Config): Promise<MigrateResult> {
  const existing = await readMeta(pool);
  if (existing) assertCompatible(existing, config);

  await pool.query(schemaSql(config.embedDim));
  await pool.query(
    `INSERT INTO hearthy_meta (key, value) VALUES ('embed_model', $1), ('embed_dim', $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [config.embedModel, String(config.embedDim)],
  );
  return { duplicatesRemoved: await normaliseDocumentPaths(pool) };
}

/**
 * Older versions keyed documents by path without normalising the Windows drive letter, so one file
 * could be stored as both `d:/...` and `D:/...`. This keeps the uppercase copy, renames the rest
 * to match `toDocumentPath` in src/ingest/loader.ts, and returns how many duplicates it deleted.
 * A stale sha256 on the kept copy is harmless: the next ingest sees the mismatch and re-embeds.
 */
async function normaliseDocumentPaths(pool: Pool): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Chunks of deleted documents go too (ON DELETE CASCADE).
    const { rowCount } = await client.query(
      `DELETE FROM documents l USING documents u
        WHERE l.path ~ '^[a-z]:' AND u.path = upper(left(l.path, 1)) || substr(l.path, 2)`,
    );
    await client.query(
      `UPDATE documents SET path = upper(left(path, 1)) || substr(path, 2) WHERE path ~ '^[a-z]:'`,
    );
    await client.query('COMMIT');
    return rowCount ?? 0;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/** Fails unless `init` has run with the same embedding model as the current config. */
export async function assertSchema(pool: Pool, config: Config): Promise<void> {
  const meta = await readMeta(pool);
  if (!meta) throw new HearthyError('The database is not initialised. Run: hearthy init');
  assertCompatible(meta, config);

  const { rows } = await pool.query<{ t: string | null }>(`SELECT to_regclass($1)::text AS t`, [
    KEYWORD_INDEX,
  ]);
  if (!rows[0]?.t) {
    throw new HearthyError(
      'The database schema is out of date (it has no keyword search index).\n' +
        'Run "hearthy init" to upgrade it. Your documents are kept.',
    );
  }
}

export async function readMeta(pool: Pool): Promise<SchemaMeta | null> {
  const { rows: tables } = await pool.query<{ t: string | null }>(
    `SELECT to_regclass('hearthy_meta')::text AS t`,
  );
  if (!tables[0]?.t) return null;

  const { rows } = await pool.query<{ key: string; value: string }>(
    'SELECT key, value FROM hearthy_meta',
  );
  const values = new Map(rows.map((row) => [row.key, row.value]));
  const embedModel = values.get('embed_model');
  const embedDim = Number(values.get('embed_dim'));
  return embedModel && embedDim ? { embedModel, embedDim } : null;
}

export async function dropSchema(pool: Pool): Promise<void> {
  await pool.query('DROP TABLE IF EXISTS chunks, documents, hearthy_meta');
}

function assertCompatible(meta: SchemaMeta, config: Config): void {
  if (meta.embedModel !== config.embedModel || meta.embedDim !== config.embedDim) {
    throw new HearthyError(
      `The database was built with ${meta.embedModel} (${meta.embedDim} dims), ` +
        `but the config uses ${config.embedModel} (${config.embedDim} dims).\n` +
        'Embeddings from different models are not comparable. Either change EMBED_MODEL/EMBED_DIM back, ' +
        'or run "hearthy reset --yes" and ingest your documents again.',
    );
  }
}
