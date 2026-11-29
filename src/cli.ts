#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Command, InvalidArgumentError } from 'commander';
import { type Config, loadConfig } from './config.js';
import { connect, type Pool } from './db/client.js';
import { assertSchema, dropSchema, migrate } from './db/migrate.js';
import { HearthyError } from './errors.js';
import { loadDataset } from './eval/dataset.js';
import { runEval } from './eval/run.js';
import { estimateTokens, extractStructured } from './extract/extract.js';
import { isSchemaName, type SchemaName, SCHEMAS } from './extract/schemas.js';
import { ingest } from './ingest/ingest.js';
import { displayPath, findFiles, loadDocument } from './ingest/loader.js';
import { LocalModels } from './llm/ollama.js';
import { ask, terminalStatus } from './rag/ask.js';
import { isRetrievalMode, RETRIEVAL_MODES, type RetrievalMode } from './rag/retrieve.js';
import { printStatus } from './status.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const program = new Command()
  .name('hearthy')
  .description(
    'Ask questions about your own documents with a local LLM. Nothing leaves your machine.',
  )
  .version('0.1.0');

program
  .command('init')
  .description('create the database schema (safe to re-run)')
  .action(() =>
    withDatabase(async (pool, config) => {
      const { duplicatesRemoved } = await migrate(pool, config);
      if (duplicatesRemoved > 0) {
        console.log(`Removed ${duplicatesRemoved} duplicate documents (drive-letter case).`);
      }
      console.log(`Database ready (embeddings: ${config.embedModel}, ${config.embedDim} dims).`);
    }),
  );

program
  .command('ingest')
  .description('add a file or folder of .md/.txt/.pdf documents; unchanged files are skipped')
  .argument('<path>', 'file or directory to ingest')
  .action((target: string) =>
    withDatabase(async (pool, config) => {
      await assertSchema(pool, config);
      const started = performance.now();
      const summary = await ingest(
        target,
        { pool, embedder: new LocalModels(config), config },
        ({ path, status, chunks, reason }) => {
          const mark = { added: '+', updated: '~', unchanged: '=', skipped: '!' }[status];
          const detail =
            status === 'skipped'
              ? `skipped: ${reason}`
              : status === 'unchanged'
                ? 'unchanged'
                : `${chunks} chunk${chunks === 1 ? '' : 's'}`;
          console.log(`  ${mark} ${displayPath(path)} (${detail})`);
        },
      );
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      const skipped = summary.skipped > 0 ? `${summary.skipped} skipped, ` : '';
      console.log(
        `\n${summary.added} added, ${summary.updated} updated, ${summary.unchanged} unchanged, ` +
          `${skipped}${summary.removed} removed · ${summary.chunks} chunks embedded in ${seconds}s`,
      );
    }),
  );

program
  .command('ask')
  .description('ask a question; the answer cites the passages it used')
  .argument('<question...>', 'your question (quotes optional)')
  .option('-k, --top-k <n>', 'number of passages to retrieve', positiveInt)
  .option('-m, --mode <mode>', 'retrieval: vector | keyword | hybrid', retrievalMode)
  .option('-c, --show-context', 'print the retrieved passages before the answer')
  .action((words: string[], opts: { topK?: number; mode?: RetrievalMode; showContext?: boolean }) =>
    withDatabase(async (pool, config) => {
      await assertSchema(pool, config);
      await ask(
        words.join(' '),
        { pool, models: new LocalModels(config) },
        {
          topK: opts.topK ?? config.topK,
          mode: opts.mode ?? config.retrievalMode,
          keywordWeight: config.keywordWeight,
          showContext: opts.showContext,
        },
      );
    }),
  );

program
  .command('eval')
  .description('score retrieval and answers against a dataset of questions with known answers')
  .argument('[dataset]', 'eval dataset (JSON)', 'evals/examples.json')
  .option('-k, --top-k <n>', 'number of passages to retrieve', positiveInt)
  .option('-m, --mode <mode>', 'retrieval: vector | keyword | hybrid', retrievalMode)
  .option('-r, --repeat <n>', 'generate each answer n times to measure consistency', positiveInt, 1)
  .option('--retrieval-only', 'skip answer generation (fast, needs only the embedding model)')
  .option('--judge [model]', 'also grade faithfulness with an LLM judge (default: CHAT_MODEL)')
  .option('-f, --filter <text>', 'only run cases whose id or category contains this text')
  .action(
    (
      datasetPath: string,
      opts: {
        topK?: number;
        mode?: RetrievalMode;
        repeat: number;
        retrievalOnly?: boolean;
        judge?: boolean | string;
        filter?: string;
      },
    ) =>
      withDatabase(async (pool, config) => {
        await assertSchema(pool, config);
        const dataset = await loadDataset(datasetPath);
        const report = await runEval(
          dataset,
          { pool, models: new LocalModels(config), config },
          {
            topK: opts.topK ?? config.topK,
            mode: opts.mode ?? config.retrievalMode,
            repeat: opts.repeat,
            retrievalOnly: opts.retrievalOnly ?? false,
            judgeModel:
              opts.judge === true
                ? config.chatModel
                : typeof opts.judge === 'string'
                  ? opts.judge
                  : null,
            filter: opts.filter,
          },
        );

        // Saved reports make it easy to compare models, chunk sizes or prompt changes over time.
        const stamp = report.createdAt.replace(/[:.]/g, '-');
        const model = report.settings.chatModel.replace(/[^\w.-]+/g, '_');
        const file = path.join(
          'evals',
          'results',
          `${stamp}-${model}-${report.settings.retrievalMode}.json`,
        );
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify(report, null, 2));
        console.log(`\nFull report: ${file.replaceAll('\\', '/')}`);
      }),
  );

program
  .command('extract')
  .description('extract structured JSON from one document (.pdf/.md/.txt) using a schema')
  .argument('<file>', 'document to extract from')
  .option(
    '-s, --schema <name>',
    `schema: ${Object.keys(SCHEMAS).join(' | ')}`,
    schemaName,
    'contract',
  )
  .option('-o, --out <file>', 'also write the JSON to this file')
  .action((file: string, opts: { schema: SchemaName; out?: string }) =>
    run(async () => {
      const config = loadConfig();
      // findFiles gives friendly errors for a missing path or an unsupported extension.
      const [documentPath, ...rest] = await findFiles(file);
      if (!documentPath || rest.length > 0) {
        throw new HearthyError('extract takes a single file, not a folder.');
      }
      const { text } = await loadDocument(documentPath);

      // Leave room for the instructions and the JSON reply; a document past this would be cut off.
      const budget = config.numCtx - 2048;
      const tokens = estimateTokens(text);
      if (tokens > budget) {
        throw new HearthyError(
          `${displayPath(file)} is about ${tokens} tokens, more than fits NUM_CTX=${config.numCtx}. ` +
            'Raise NUM_CTX (if the model and memory allow) or extract from a shorter document.',
        );
      }

      const status = terminalStatus();
      status.show(`Extracting with ${config.chatModel}…`);
      const started = performance.now();
      const result = await extractStructured(text, SCHEMAS[opts.schema], new LocalModels(config));
      status.clear();

      const json = JSON.stringify(result.data, null, 2);
      console.log(json);
      if (opts.out) await writeFile(opts.out, `${json}\n`);

      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      const tries = result.attempts === 1 ? '1 attempt' : `${result.attempts} attempts`;
      console.error(`\n${opts.schema} · ${tries} · ${seconds}s`);
      for (const { field, quote } of result.unverified) {
        console.error(`  ! evidence for "${field}" not found in the document: "${quote}"`);
      }
      if (result.missingEvidence.length > 0) {
        console.error(`  ? no evidence given for: ${result.missingEvidence.join(', ')}`);
      }
    }),
  );

program
  .command('status')
  .description('check Postgres, Ollama and the configured models')
  .action(() =>
    run(async () => {
      if (!(await printStatus(loadConfig()))) process.exitCode = 1;
    }),
  );

program
  .command('reset')
  .description('delete all ingested documents and the schema')
  .option('--yes', 'confirm deletion')
  .action((opts: { yes?: boolean }) =>
    withDatabase(async (pool) => {
      if (!opts.yes) {
        throw new HearthyError(
          'This deletes every ingested document. Re-run with --yes to confirm.',
        );
      }
      await dropSchema(pool);
      console.log('Database reset. Run "hearthy init" to start again.');
    }),
  );

await program.parseAsync();

function positiveInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError('must be a positive integer');
  return n;
}

function schemaName(value: string): SchemaName {
  if (!isSchemaName(value)) {
    throw new InvalidArgumentError(`must be one of: ${Object.keys(SCHEMAS).join(', ')}`);
  }
  return value;
}

function retrievalMode(value: string): RetrievalMode {
  if (!isRetrievalMode(value)) {
    throw new InvalidArgumentError(`must be one of: ${RETRIEVAL_MODES.join(', ')}`);
  }
  return value;
}

async function withDatabase(fn: (pool: Pool, config: Config) => Promise<void>): Promise<void> {
  await run(async () => {
    const config = loadConfig();
    const pool = await connect(config.databaseUrl);
    try {
      await fn(pool, config);
    } finally {
      await pool.end();
    }
  });
}

async function run(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof HearthyError) {
      console.error(`\n${err.message}`);
    } else {
      console.error(err);
    }
    process.exitCode = 1;
  }
}
