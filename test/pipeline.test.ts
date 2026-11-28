/**
 * End-to-end pipeline test against a real Postgres + pgvector, with a deterministic fake embedder
 * standing in for Ollama. Runs only when TEST_DATABASE_URL is set (see README → Development).
 */
import { existsSync } from 'node:fs';
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { toSql } from 'pgvector';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULTS, type Config } from '../src/config.js';
import { connect, type Pool } from '../src/db/client.js';
import { assertSchema, dropSchema, migrate } from '../src/db/migrate.js';
import { HearthyError } from '../src/errors.js';
import { ingest } from '../src/ingest/ingest.js';
import type { Embedder, LocalModels } from '../src/llm/ollama.js';
import { ask, retrieveFor } from '../src/rag/ask.js';
import { retrieve, retrieveHybrid, retrieveKeyword } from '../src/rag/retrieve.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const databaseUrl = process.env.TEST_DATABASE_URL;
const config: Config = { ...DEFAULTS, databaseUrl: databaseUrl ?? '' };

/** Bag-of-words hashing: texts sharing words get similar vectors, which is all retrieval needs here. */
const fakeEmbedder: Embedder = {
  async embed(texts) {
    return texts.map((text) => {
      const vector = new Array<number>(config.embedDim).fill(0);
      for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
        let hash = 2166136261;
        for (const char of word) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
        vector[(hash >>> 0) % config.embedDim]! += 1;
      }
      const norm = Math.hypot(...vector) || 1;
      return vector.map((v) => v / norm);
    });
  },
};

describe.skipIf(!databaseUrl)('pipeline (Postgres + pgvector)', () => {
  let pool: Pool;
  let dir: string;
  const deps = () => ({ pool, embedder: fakeEmbedder, config });

  beforeAll(async () => {
    pool = await connect(config.databaseUrl);
  });

  afterAll(async () => {
    await dropSchema(pool);
    await pool.end();
  });

  beforeEach(async () => {
    await dropSchema(pool);
    await migrate(pool, config);
    dir = await mkdtemp(path.join(tmpdir(), 'hearthy-'));
    await writeFile(
      path.join(dir, 'kettle.md'),
      '# Kettle K2\nError E4 means the kettle is dry. Fill water and reset.',
    );
    await writeFile(path.join(dir, 'garden.txt'), 'Water tomatoes every morning in summer.');
    await writeFile(path.join(dir, 'ignored.json'), '{"not": "ingested"}');
    return () => rm(dir, { recursive: true, force: true });
  });

  it('ingests supported files and retrieves the most relevant chunk first', async () => {
    const summary = await ingest(dir, deps());
    expect(summary).toMatchObject({ added: 2, updated: 0, unchanged: 0, removed: 0 });

    const [query] = await fakeEmbedder.embed(['what does kettle error E4 mean'], 'query');
    const results = await retrieve(pool, query!, 2);
    expect(results).toHaveLength(2);
    expect(results[0]!.path.endsWith('/kettle.md')).toBe(true);
    expect(results[0]!.score).toBeGreaterThan(results[1]!.score);
  });

  it('skips unchanged files, replaces changed ones and removes deleted ones', async () => {
    await ingest(dir, deps());

    await writeFile(path.join(dir, 'garden.txt'), 'Water tomatoes twice a day in a heatwave.');
    await unlink(path.join(dir, 'kettle.md'));
    const summary = await ingest(dir, deps());
    expect(summary).toMatchObject({ added: 0, updated: 1, unchanged: 0, removed: 1 });

    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM chunks');
    expect(rows[0]!.n).toBe(1);

    expect(await ingest(dir, deps())).toMatchObject({ unchanged: 1, updated: 0 });
  });

  it('finds exact tokens with keyword search, ignoring chunks without them', async () => {
    await ingest(dir, deps());

    const results = await retrieveKeyword(pool, 'What does error E4 mean?', 5);
    expect(results).toHaveLength(1);
    expect(results[0]!.path.endsWith('/kettle.md')).toBe(true);
    expect(results[0]!.score).toBeGreaterThan(0);

    // Stemming: "watering" matches "water" in both files. Stop words alone match nothing.
    expect(await retrieveKeyword(pool, 'watering', 5)).toHaveLength(2);
    expect(await retrieveKeyword(pool, 'what is the', 5)).toEqual([]);
    expect(await retrieveKeyword(pool, '?!', 5)).toEqual([]);
  });

  it('ranks keyword matches with BM25: a rare word beats a repeated common one', async () => {
    const files = {
      'a.txt': 'error error error error',
      'b.txt': 'zebra',
      'c.txt': 'error',
      'd.txt': 'error',
    };
    for (const [name, text] of Object.entries(files)) await writeFile(path.join(dir, name), text);
    await unlink(path.join(dir, 'kettle.md'));
    await unlink(path.join(dir, 'garden.txt'));
    await ingest(dir, deps());

    const results = await retrieveKeyword(pool, 'error zebra', 5);
    expect(results.map((r) => path.basename(r.path))).toEqual(['b.txt', 'a.txt', 'c.txt', 'd.txt']);
    expect(results.map((r) => r.keywordRank)).toEqual([1, 2, 3, 4]);
  });

  it('fuses vector and keyword results, recording each rank', async () => {
    await ingest(dir, deps());

    const question = 'what does kettle error E4 mean';
    const [query] = await fakeEmbedder.embed([question], 'query');
    const results = await retrieveHybrid(pool, question, query!, 2);

    expect(results).toHaveLength(2);
    expect(results[0]!.path.endsWith('/kettle.md')).toBe(true);
    expect(results[0]).toMatchObject({ vectorRank: 1, keywordRank: 1 });
    expect(results[1]!.keywordRank).toBeUndefined();
    expect(results[0]!.score).toBeGreaterThan(results[1]!.score);
  });

  it('retrieves through every mode, recording ranks, and skips embedding for keyword', async () => {
    await ingest(dir, deps());
    const question = 'what does kettle error E4 mean';
    const models = fakeEmbedder;

    const vector = await retrieveFor(question, { pool, models }, { topK: 2, mode: 'vector' });
    expect(vector.map((c) => c.vectorRank)).toEqual([1, 2]);
    expect(vector[0]!.path.endsWith('/kettle.md')).toBe(true);

    const hybrid = await retrieveFor(question, { pool, models }, { topK: 2, mode: 'hybrid' });
    expect(hybrid[0]).toMatchObject({ vectorRank: 1, keywordRank: 1 });

    const noEmbedder: Embedder = {
      embed: () => Promise.reject(new Error('keyword mode must not embed')),
    };
    const keyword = await retrieveFor(
      question,
      { pool, models: noEmbedder },
      { topK: 2, mode: 'keyword' },
    );
    expect(keyword).toHaveLength(1);
    expect(keyword[0]).toMatchObject({ keywordRank: 1 });
    expect(keyword[0]!.path.endsWith('/kettle.md')).toBe(true);
  });

  it('shows progress while working and clears it before the answer streams', async () => {
    await ingest(dir, deps());
    const events: string[] = [];
    const status = {
      show: (text: string) => events.push(`show: ${text}`),
      clear: () => events.push('clear'),
    };
    const models = {
      ...fakeEmbedder,
      async *streamChat() {
        yield 'Dry';
        yield ' [1]';
      },
    } as unknown as LocalModels;
    let out = '';

    await ask(
      'error E4',
      { pool, models },
      { topK: 1, mode: 'keyword' },
      (text) => {
        events.push('write');
        out += text;
      },
      status,
    );

    expect(events.slice(0, 5)).toEqual([
      'show: Searching (keyword)…',
      'clear',
      'show: Found 1 passage · generating the answer (the first one can take a while)…',
      'clear',
      'write',
    ]);
    expect(out).toMatch(/^Dry \[1\]\n\nSources:\n {2}\[1\] .*kettle\.md/);
  });

  it('upgrades a database created before keyword search, keeping its documents', async () => {
    await ingest(dir, deps());
    await pool.query('ALTER TABLE chunks DROP COLUMN tsv'); // also drops its index
    await expect(assertSchema(pool, config)).rejects.toThrow(/hearthy init/);

    await migrate(pool, config);
    await assertSchema(pool, config);
    const { rows } = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM chunks WHERE tsv IS NOT NULL',
    );
    expect(rows[0]!.n).toBe(2);
    expect(await retrieveKeyword(pool, 'E4', 5)).toHaveLength(1);
  });

  it('merges documents stored under both drive-letter cases', async () => {
    const [vector] = await fakeEmbedder.embed(['x'], 'document');
    for (const docPath of ['d:/lib/a.md', 'D:/lib/a.md', 'd:/lib/b.md']) {
      const { rows } = await pool.query<{ id: number }>(
        `INSERT INTO documents (path, sha256) VALUES ($1, 'sha') RETURNING id`,
        [docPath],
      );
      await pool.query(
        `INSERT INTO chunks (document_id, ord, content, embedding) VALUES ($1, 0, 'x', $2)`,
        [rows[0]!.id, toSql(vector!)],
      );
    }

    expect(await migrate(pool, config)).toEqual({ duplicatesRemoved: 1 });
    const { rows } = await pool.query<{ path: string }>('SELECT path FROM documents ORDER BY path');
    expect(rows.map((row) => row.path)).toEqual(['D:/lib/a.md', 'D:/lib/b.md']);
    const { rows: chunks } = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM chunks',
    );
    expect(chunks[0]!.n).toBe(2);

    expect(await migrate(pool, config)).toEqual({ duplicatesRemoved: 0 });
  });

  it('refuses to run against a schema built for a different embedding model', async () => {
    await expect(assertSchema(pool, { ...config, embedModel: 'other-model' })).rejects.toThrow(
      HearthyError,
    );
  });
});
