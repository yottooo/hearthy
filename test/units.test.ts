import { describe, expect, it } from 'vitest';
import { DEFAULTS, loadConfig, redactUrl } from '../src/config.js';
import { HearthyError, isConnectionRefused } from '../src/errors.js';
import { displayPath, normaliseDriveLetter, toDocumentPath } from '../src/ingest/loader.js';
import { embedPrefix, hasModel } from '../src/llm/ollama.js';
import { describeMatch, terminalStatus } from '../src/rag/ask.js';
import { buildMessages, citedPassages, SYSTEM_PROMPT } from '../src/rag/prompt.js';
import {
  candidateCount,
  fuseRrf,
  keywordQuery,
  RRF_K,
  type RetrievedChunk,
} from '../src/rag/retrieve.js';

describe('loadConfig', () => {
  it('uses defaults for unset or empty variables', () => {
    expect(loadConfig({})).toEqual(DEFAULTS);
    expect(loadConfig({ CHAT_MODEL: '' }).chatModel).toBe(DEFAULTS.chatModel);
  });

  it('parses numeric settings', () => {
    const config = loadConfig({ TOP_K: '8', CHUNK_OVERLAP: '0', CHAT_MODEL: 'qwen2.5:7b' });
    expect(config).toMatchObject({ topK: 8, chunkOverlap: 0, chatModel: 'qwen2.5:7b' });
  });

  it('rejects invalid numbers and overlap >= size', () => {
    expect(() => loadConfig({ TOP_K: 'many' })).toThrow(HearthyError);
    expect(() => loadConfig({ TOP_K: '0' })).toThrow(HearthyError);
    expect(() => loadConfig({ CHUNK_SIZE: '100', CHUNK_OVERLAP: '100' })).toThrow(HearthyError);
  });

  it('reads the retrieval mode, defaulting to hybrid', () => {
    expect(loadConfig({}).retrievalMode).toBe('hybrid');
    expect(loadConfig({ RETRIEVAL_MODE: 'vector' }).retrievalMode).toBe('vector');
    expect(loadConfig({ RETRIEVAL_MODE: 'hybrid' }).retrievalMode).toBe('hybrid');
    expect(() => loadConfig({ RETRIEVAL_MODE: 'fuzzy' })).toThrow(/vector, keyword, hybrid/);
  });

  it('reads the keyword weight, defaulting to 2', () => {
    expect(loadConfig({}).keywordWeight).toBe(2);
    expect(loadConfig({ KEYWORD_WEIGHT: '0.5' }).keywordWeight).toBe(0.5);
    expect(() => loadConfig({ KEYWORD_WEIGHT: '-1' })).toThrow(HearthyError);
    expect(() => loadConfig({ KEYWORD_WEIGHT: 'abc' })).toThrow(HearthyError);
  });
});

describe('terminalStatus', () => {
  const fakeStream = (isTTY: boolean) => {
    const written: string[] = [];
    const stream = { isTTY, write: (text: string) => written.push(text) };
    return { stream: stream as unknown as NodeJS.WriteStream, written };
  };

  it('replaces and erases its line in a terminal', () => {
    const { stream, written } = fakeStream(true);
    const status = terminalStatus(stream);
    status.show('Searching…');
    status.show('Generating…');
    status.clear();
    status.clear(); // nothing left to erase
    expect(written).toEqual(['Searching…', '\r\x1b[2K', 'Generating…', '\r\x1b[2K']);
  });

  it('stays silent when stderr is not a terminal', () => {
    const { stream, written } = fakeStream(false);
    const status = terminalStatus(stream);
    status.show('Searching…');
    status.clear();
    expect(written).toEqual([]);
  });
});

describe('describeMatch', () => {
  const chunk = { id: 1, path: 'a.md', ord: 0, content: 'x', score: 0.0328 };

  it('shows the score for vector search and ranks for the others', () => {
    expect(describeMatch({ ...chunk, score: 0.7123, vectorRank: 1 }, 'vector')).toBe('score 0.712');
    expect(describeMatch({ ...chunk, keywordRank: 2 }, 'keyword')).toBe('keyword #2');
    expect(describeMatch({ ...chunk, vectorRank: 6, keywordRank: 1 }, 'hybrid')).toBe(
      'rrf 0.0328 · vector #6 · keyword #1',
    );
  });

  it('marks a list the chunk was missing from', () => {
    expect(describeMatch({ ...chunk, vectorRank: 3 }, 'hybrid')).toBe(
      'rrf 0.0328 · vector #3 · keyword —',
    );
  });
});

describe('redactUrl', () => {
  it('hides the password', () => {
    expect(redactUrl('postgres://user:secret@localhost:5433/db')).toBe(
      'postgres://user:****@localhost:5433/db',
    );
  });
});

describe('isConnectionRefused', () => {
  it('finds ECONNREFUSED in nested causes and aggregate errors', () => {
    const refused = Object.assign(new Error('connect'), { code: 'ECONNREFUSED' });
    expect(isConnectionRefused(new TypeError('fetch failed', { cause: refused }))).toBe(true);
    expect(isConnectionRefused(new AggregateError([new Error('x'), refused]))).toBe(true);
    expect(isConnectionRefused(new Error('other'))).toBe(false);
  });
});

describe('embedPrefix', () => {
  it('labels documents and queries for nomic-embed-text', () => {
    expect(embedPrefix('nomic-embed-text', 'document')).toBe('search_document: ');
    expect(embedPrefix('nomic-embed-text:v1.5', 'query')).toBe('search_query: ');
  });

  it('adds nothing for models without a known prefix', () => {
    expect(embedPrefix('all-minilm', 'query')).toBe('');
  });
});

describe('hasModel', () => {
  const pulled = ['llama3.1:8b', 'nomic-embed-text:latest'];

  it('treats an untagged name as :latest', () => {
    expect(hasModel(pulled, 'nomic-embed-text')).toBe(true);
    expect(hasModel(pulled, 'llama3.1:8b')).toBe(true);
    expect(hasModel(pulled, 'llama3.1')).toBe(false);
  });
});

describe('displayPath', () => {
  it('shows paths under the working directory as relative', () => {
    expect(displayPath('/home/me/notes/a.md', '/home/me')).toBe('notes/a.md');
    expect(displayPath('/elsewhere/b.md', '/home/me')).toBe('/elsewhere/b.md');
  });
});

describe('normaliseDriveLetter', () => {
  it('uppercases a lowercase drive letter and leaves everything else alone', () => {
    expect(normaliseDriveLetter('d:/a/b.md')).toBe('D:/a/b.md');
    expect(normaliseDriveLetter('D:/x')).toBe('D:/x');
    expect(normaliseDriveLetter('/home/me/a.md')).toBe('/home/me/a.md');
  });
});

describe('toDocumentPath', () => {
  it.runIf(process.platform === 'win32')('gives one key whatever the drive-letter case', () => {
    expect(toDocumentPath('d:\\x\\a.md')).toBe('D:/x/a.md');
    expect(toDocumentPath('D:\\x\\a.md')).toBe('D:/x/a.md');
  });
});

describe('buildMessages', () => {
  it('numbers each passage with its source and ends with the question', () => {
    const messages = buildMessages(
      'What is E4?',
      [
        {
          id: 1,
          path: '/docs/kettle.md',
          ord: 0,
          content: 'E4 means the kettle is dry.',
          score: 0.9,
        },
        { id: 2, path: '/docs/faq.md', ord: 2, content: 'Descale monthly.', score: 0.7 },
      ],
      (p) => p.replace('/docs/', ''),
    );

    expect(messages[0]).toEqual({ role: 'system', content: SYSTEM_PROMPT });
    const user = messages[1]!.content;
    expect(user).toContain('[1] (source: kettle.md)\nE4 means the kettle is dry.');
    expect(user).toContain('[2] (source: faq.md)\nDescale monthly.');
    expect(user.endsWith('Question: What is E4?')).toBe(true);
  });
});

describe('citedPassages', () => {
  it('collects single, adjacent and comma-separated citations', () => {
    expect(citedPassages('See [1]. Also [2][4] and [3, 5].', 5)).toEqual(new Set([1, 2, 3, 4, 5]));
  });

  it('ignores numbers outside the retrieved range and non-citations', () => {
    expect(citedPassages('As [0] and [9] say, use array[i] or [x].', 5)).toEqual(new Set());
  });
});

describe('keywordQuery', () => {
  it('ORs the words together, lowercased and deduplicated', () => {
    expect(keywordQuery('What does E4 mean? e4!')).toBe('what | does | e4 | mean');
  });

  it('drops tsquery operators and punctuation, so input cannot change the query structure', () => {
    expect(keywordQuery("E4 & !dry | :* 'quote' (x)")).toBe('e4 | dry | quote | x');
  });

  it('keeps non-Latin letters such as Cyrillic', () => {
    expect(keywordQuery('чл. 45 от Закона')).toBe('чл | 45 | от | закона');
  });

  it('returns null when there are no words', () => {
    expect(keywordQuery('?!  ...')).toBeNull();
    expect(keywordQuery('')).toBeNull();
  });
});

describe('fuseRrf', () => {
  const c = (id: number): RetrievedChunk => ({
    id,
    path: `/docs/${id}.md`,
    ord: 0,
    content: `chunk ${id}`,
    score: 0.5,
  });
  const ids = (chunks: RetrievedChunk[]) => chunks.map((chunk) => chunk.id);

  it('weights a list: a lower keyword weight lets vector rank 2 beat keyword rank 1', () => {
    const lists = (weight: number) => [
      { name: 'vector' as const, chunks: [c(1), c(2)] },
      { name: 'keyword' as const, chunks: [c(3)], weight },
    ];
    expect(ids(fuseRrf(lists(1), 3))).toEqual([1, 3, 2]);
    expect(ids(fuseRrf(lists(0.5), 3))).toEqual([1, 2, 3]);
    expect(fuseRrf(lists(0.5), 3)[2]!.score).toBeCloseTo(0.5 / (RRF_K + 1));
  });

  it('ranks a chunk found by both retrievers above chunks found by one', () => {
    const fused = fuseRrf(
      [
        { name: 'vector', chunks: [c(1), c(2), c(3)] },
        { name: 'keyword', chunks: [c(4), c(3)] },
      ],
      10,
    );
    // 3 is ranked 3rd and 2nd: 1/63 + 1/62 beats 1's 1/61 alone.
    expect(ids(fused)).toEqual([3, 1, 4, 2]);
    expect(fused[0]!.score).toBeCloseTo(1 / (RRF_K + 3) + 1 / (RRF_K + 2));
  });

  it('merges duplicates and records the rank from each list', () => {
    const fused = fuseRrf(
      [
        { name: 'vector', chunks: [c(1), c(2)] },
        { name: 'keyword', chunks: [c(2)] },
      ],
      10,
    );
    expect(fused).toHaveLength(2);
    expect(fused.find((chunk) => chunk.id === 2)).toMatchObject({ vectorRank: 2, keywordRank: 1 });
    expect(fused.find((chunk) => chunk.id === 1)).toMatchObject({ vectorRank: 1 });
    expect(fused.find((chunk) => chunk.id === 1)!.keywordRank).toBeUndefined();
  });

  it('keeps one list order when the other is empty, and truncates to k', () => {
    const fused = fuseRrf(
      [
        { name: 'vector', chunks: [c(5), c(6), c(7)] },
        { name: 'keyword', chunks: [] },
      ],
      2,
    );
    expect(ids(fused)).toEqual([5, 6]);
  });

  it('breaks ties by vector rank, so equal scores have a stable order', () => {
    const fused = fuseRrf(
      [
        { name: 'vector', chunks: [c(1), c(2)] },
        { name: 'keyword', chunks: [c(2), c(1)] },
      ],
      10,
    );
    expect(ids(fused)).toEqual([1, 2]);
  });

  it('does not change the chunks it was given', () => {
    const input = c(1);
    fuseRrf([{ name: 'vector', chunks: [input] }], 1);
    expect(input).toEqual(c(1));
  });
});

describe('candidateCount', () => {
  it('fetches at least 20 candidates, or 4x k for large k', () => {
    expect(candidateCount(5)).toBe(20);
    expect(candidateCount(10)).toBe(40);
  });
});
