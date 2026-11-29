import type { Message } from 'ollama';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { HearthyError } from '../src/errors.js';
import {
  estimateTokens,
  extractStructured,
  findMissingEvidence,
  findUnverified,
  type JsonCompleter,
  normaliseForMatch,
} from '../src/extract/extract.js';
import { contractSchema, isSchemaName } from '../src/extract/schemas.js';

const DOC = 'Either party may terminate by giving at least ninety (90) days\nwritten notice.';

const schema = z.object({
  noticeDays: z.number().int().nullable(),
  evidence: z.array(z.object({ field: z.string(), quote: z.string() })),
});

/** A fake model that replays canned replies and records every conversation it was sent. */
function fakeModel(replies: (unknown | Error)[]) {
  const calls: { messages: Message[]; schema: object }[] = [];
  const model: JsonCompleter = {
    async completeJson<T>(messages: Message[], jsonSchema: object): Promise<T> {
      calls.push({ messages: structuredClone(messages), schema: jsonSchema });
      const reply = replies[calls.length - 1];
      if (reply instanceof Error) throw reply;
      return reply as T;
    },
  };
  return { model, calls };
}

const good = {
  noticeDays: 90,
  evidence: [{ field: 'noticeDays', quote: 'at least ninety (90) days written notice' }],
};

describe('extractStructured', () => {
  it('sends the JSON Schema and returns validated data on the first try', async () => {
    const { model, calls } = fakeModel([good]);
    const result = await extractStructured(DOC, schema, model);
    expect(result).toEqual({ data: good, attempts: 1, unverified: [], missingEvidence: [] });
    expect(calls[0]!.schema).toMatchObject({
      type: 'object',
      required: ['noticeDays', 'evidence'],
    });
    expect(calls[0]!.messages.at(-1)!.content).toContain(DOC);
  });

  it('feeds validation errors back and retries', async () => {
    const { model, calls } = fakeModel([{ noticeDays: 'ninety', evidence: [] }, good]);
    const result = await extractStructured(DOC, schema, model);
    expect(result.attempts).toBe(2);
    expect(result.data.noticeDays).toBe(90);
    const feedback = calls[1]!.messages.at(-1)!.content;
    expect(feedback).toContain('failed validation');
    expect(feedback).toContain('noticeDays');
  });

  it('retries when the reply is not JSON', async () => {
    const { model } = fakeModel([new SyntaxError('Unexpected token'), good]);
    expect((await extractStructured(DOC, schema, model)).attempts).toBe(2);
  });

  it('gives up with the last error after maxAttempts', async () => {
    const bad = { noticeDays: 1.5, evidence: [] };
    const { model, calls } = fakeModel([bad, bad, bad]);
    await expect(extractStructured(DOC, schema, model, { maxAttempts: 3 })).rejects.toThrow(
      HearthyError,
    );
    expect(calls).toHaveLength(3);
  });

  it('lets connection errors through instead of retrying', async () => {
    const { model, calls } = fakeModel([new Error('ECONNREFUSED')]);
    await expect(extractStructured(DOC, schema, model)).rejects.toThrow('ECONNREFUSED');
    expect(calls).toHaveLength(1);
  });
});

describe('findUnverified', () => {
  it('accepts quotes that differ only in case, spacing and line breaks', () => {
    const data = { evidence: [{ field: 'a', quote: 'NINETY (90) days written   notice.' }] };
    expect(findUnverified(data, DOC)).toEqual([]);
  });

  it('flags quotes that are not in the document', () => {
    const invented = { field: 'noticeDays', quote: 'sixty (60) days notice' };
    const empty = { field: 'x', quote: '  ' };
    expect(findUnverified({ evidence: [invented, empty] }, DOC)).toEqual([invented, empty]);
  });

  it('copes with data that has no evidence', () => {
    expect(findUnverified({}, DOC)).toEqual([]);
  });
});

describe('findMissingEvidence', () => {
  it('lists fields with a value but no quote, ignoring nulls and empty lists', () => {
    const data = {
      title: 'MSA',
      parties: [],
      governingLaw: null,
      noticeDays: 90,
      evidence: [{ field: 'noticeDays', quote: '…' }],
    };
    expect(findMissingEvidence(data)).toEqual(['title']);
  });
});

describe('helpers', () => {
  it('treats all quote marks alike, since the model rewrites inner double quotes', () => {
    expect(normaliseForMatch('(the “Client’s”  data)')).toBe(
      normaliseForMatch("(the 'Client's' data)"),
    );
    expect(normaliseForMatch('(the "Agreement")')).toBe("(the 'agreement')");
  });

  it('estimates tokens at about four characters each', () => {
    expect(estimateTokens('a'.repeat(400))).toBe(100);
  });

  it('knows the schema names', () => {
    expect(isSchemaName('contract')).toBe(true);
    expect(isSchemaName('toString')).toBe(false);
  });

  it('contract schema rejects impossible dates', () => {
    const base = {
      title: null,
      parties: [
        { name: 'A', role: null },
        { name: 'B', role: null },
      ],
      effectiveDate: null,
      initialTermMonths: null,
      autoRenews: null,
      terminationNoticeDays: null,
      paymentTermDays: null,
      governingLaw: null,
      evidence: [],
    };
    expect(contractSchema.safeParse({ ...base, agreementDate: '2025-03-03' }).success).toBe(true);
    expect(contractSchema.safeParse({ ...base, agreementDate: '2025-02-30' }).success).toBe(false);
  });
});
