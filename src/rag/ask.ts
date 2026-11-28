import type { Pool } from '../db/client.js';
import { displayPath } from '../ingest/loader.js';
import type { Embedder, LocalModels } from '../llm/ollama.js';
import { buildMessages, citedPassages } from './prompt.js';
import {
  retrieve,
  retrieveHybrid,
  retrieveKeyword,
  type RetrievalMode,
  type RetrievedChunk,
} from './retrieve.js';

export type RetrievalOptions = Pick<AskOptions, 'topK' | 'mode' | 'keywordWeight'>;

export interface AskOptions {
  topK: number;
  mode: RetrievalMode;
  /** Weight of the keyword list in hybrid fusion (1 = equal to vector). */
  keywordWeight?: number;
  /** Print the retrieved passages before the answer. */
  showContext?: boolean;
}

export interface Answer {
  text: string;
  /** 1-based passage numbers the answer cites. */
  cited: Set<number>;
}

/**
 * Step 1 of RAG: fetch the chunks most relevant to the question. Both `ask` and `eval` come through
 * here, so the eval measures exactly the retrieval users get.
 */
export async function retrieveFor(
  question: string,
  { pool, models }: { pool: Pool; models: Embedder },
  { topK, mode, keywordWeight = 1 }: RetrievalOptions,
): Promise<RetrievedChunk[]> {
  // Keyword search needs no embedding, so it works without calling the model.
  if (mode === 'keyword') return retrieveKeyword(pool, question, topK);

  const [queryEmbedding] = await models.embed([question], 'query');
  return mode === 'hybrid'
    ? retrieveHybrid(pool, question, queryEmbedding!, topK, keywordWeight)
    : retrieve(pool, queryEmbedding!, topK);
}

/** Why a passage was picked, for `ask -c`: its score, or its rank in each retriever's list. */
export function describeMatch(chunk: RetrievedChunk, mode: RetrievalMode): string {
  const rank = (n: number | undefined) => (n === undefined ? '—' : `#${n}`);
  switch (mode) {
    case 'vector':
      return `score ${chunk.score.toFixed(3)}`;
    case 'keyword':
      return `keyword ${rank(chunk.keywordRank)}`;
    case 'hybrid':
      return (
        `rrf ${chunk.score.toFixed(4)} · ` +
        `vector ${rank(chunk.vectorRank)} · keyword ${rank(chunk.keywordRank)}`
      );
  }
}

/** Step 2 of RAG: have the chat model answer from the retrieved chunks. */
export async function generateAnswer(
  question: string,
  chunks: RetrievedChunk[],
  models: LocalModels,
  onToken: (token: string) => void = () => {},
): Promise<Answer> {
  let text = '';
  for await (const token of models.streamChat(buildMessages(question, chunks, displayPath))) {
    text += token;
    onToken(token);
  }
  return { text, cited: citedPassages(text, chunks.length) };
}

/** A transient progress line, replaced by the next one and cleared when the answer starts. */
export interface Status {
  show(text: string): void;
  clear(): void;
}

/**
 * Progress on stderr, only in an interactive terminal: the first answer can take a while, since
 * Ollama loads the chat model into memory, and silence looks like a hang. Kept off stdout, so
 * piped answers stay clean, and skipped when stderr is redirected.
 */
export function terminalStatus(stream: NodeJS.WriteStream = process.stderr): Status {
  if (!stream.isTTY) return { show: () => {}, clear: () => {} };
  let visible = false;
  const clear = () => {
    if (visible) stream.write('\r\x1b[2K'); // back to column 0, erase the line
    visible = false;
  };
  return {
    show(text) {
      clear();
      stream.write(text);
      visible = true;
    },
    clear,
  };
}

export async function ask(
  question: string,
  deps: { pool: Pool; models: LocalModels },
  { topK, mode, keywordWeight, showContext = false }: AskOptions,
  write: (text: string) => void = (text) => process.stdout.write(text),
  status: Status = terminalStatus(),
): Promise<void> {
  status.show(`Searching (${mode})…`);
  const chunks = await retrieveFor(question, deps, { topK, mode, keywordWeight });
  status.clear();

  if (chunks.length === 0) {
    // Vector search always returns something once documents exist; keyword search may not.
    write(
      mode === 'keyword'
        ? 'No passage contains a word from the question. Try --mode vector or --mode hybrid.\n'
        : 'No documents ingested yet. Run: hearthy ingest <path>\n',
    );
    return;
  }

  if (showContext) {
    for (const [i, chunk] of chunks.entries()) {
      write(`\n── [${i + 1}] ${displayPath(chunk.path)} · ${describeMatch(chunk, mode)}\n`);
      write(`${chunk.content}\n`);
    }
    write('\n');
  }

  const found = `Found ${chunks.length} passage${chunks.length === 1 ? '' : 's'}`;
  status.show(`${found} · generating the answer (the first one can take a while)…`);
  let answer: Answer;
  try {
    answer = await generateAnswer(question, chunks, deps.models, (token) => {
      status.clear();
      write(token);
    });
  } finally {
    status.clear(); // also when Ollama fails, so the error isn't printed after the status text
  }
  const { cited } = answer;

  // Cited passages first, so an answer that cites nothing (or the wrong thing) is easy to spot.
  const source = (i: number) =>
    `  [${i + 1}] ${displayPath(chunks[i]!.path)} (chunk ${chunks[i]!.ord + 1})\n`;
  const indices = [...chunks.keys()];

  write('\n\nSources:\n');
  if (cited.size === 0) write('  (the answer cites no passages)\n');
  for (const i of indices.filter((i) => cited.has(i + 1))) write(source(i));

  const uncited = indices.filter((i) => !cited.has(i + 1));
  if (uncited.length > 0) {
    write('\nAlso retrieved:\n');
    for (const i of uncited) write(source(i));
  }
}
