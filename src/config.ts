import { HearthyError } from './errors.js';
import { isRetrievalMode, RETRIEVAL_MODES, type RetrievalMode } from './rag/retrieve.js';

export interface Config {
  databaseUrl: string;
  ollamaUrl: string;
  chatModel: string;
  embedModel: string;
  embedDim: number;
  numCtx: number;
  topK: number;
  /** Default retriever for ask and eval; --mode overrides it. */
  retrievalMode: RetrievalMode;
  /** Weight of the keyword list in hybrid fusion; 1 trusts it as much as vector search. */
  keywordWeight: number;
  chunkSize: number;
  chunkOverlap: number;
}

export const DEFAULTS: Config = {
  databaseUrl: 'postgres://hearthy:hearthy@localhost:5433/hearthy',
  ollamaUrl: 'http://127.0.0.1:11434',
  chatModel: 'llama3.1:8b',
  embedModel: 'nomic-embed-text',
  embedDim: 768,
  numCtx: 8192,
  topK: 5,
  retrievalMode: 'hybrid',
  keywordWeight: 2,
  chunkSize: 1000,
  chunkOverlap: 150,
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const config: Config = {
    databaseUrl: env.DATABASE_URL || DEFAULTS.databaseUrl,
    ollamaUrl: env.OLLAMA_URL || DEFAULTS.ollamaUrl,
    chatModel: env.CHAT_MODEL || DEFAULTS.chatModel,
    embedModel: env.EMBED_MODEL || DEFAULTS.embedModel,
    embedDim: positiveInt(env, 'EMBED_DIM', DEFAULTS.embedDim),
    numCtx: positiveInt(env, 'NUM_CTX', DEFAULTS.numCtx),
    topK: positiveInt(env, 'TOP_K', DEFAULTS.topK),
    retrievalMode: retrievalMode(env.RETRIEVAL_MODE),
    keywordWeight: nonNegativeNumber(env, 'KEYWORD_WEIGHT', DEFAULTS.keywordWeight),
    chunkSize: positiveInt(env, 'CHUNK_SIZE', DEFAULTS.chunkSize),
    chunkOverlap: positiveInt(env, 'CHUNK_OVERLAP', DEFAULTS.chunkOverlap, { allowZero: true }),
  };

  if (config.chunkOverlap >= config.chunkSize) {
    throw new HearthyError('CHUNK_OVERLAP must be smaller than CHUNK_SIZE.');
  }
  return config;
}

function retrievalMode(raw: string | undefined): RetrievalMode {
  if (raw === undefined || raw === '') return DEFAULTS.retrievalMode;
  if (!isRetrievalMode(raw)) {
    throw new HearthyError(`RETRIEVAL_MODE must be one of: ${RETRIEVAL_MODES.join(', ')}.`);
  }
  return raw;
}

function nonNegativeNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new HearthyError(`${name} must be a number of 0 or more.`);
  }
  return value;
}

function positiveInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  { allowZero = false } = {},
): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new HearthyError(`${name} must be a ${allowZero ? 'non-negative' : 'positive'} integer.`);
  }
  return value;
}

/** Database URL with the password hidden, for printing. */
export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.password) parsed.password = '****';
    return parsed.toString();
  } catch {
    return url;
  }
}
