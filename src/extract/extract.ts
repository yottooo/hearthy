import type { Message } from 'ollama';
import { z } from 'zod';
import { HearthyError } from '../errors.js';

/** The one model call extraction needs; LocalModels implements it, tests pass a fake. */
export interface JsonCompleter {
  completeJson<T>(messages: Message[], schema: object): Promise<T>;
}

export interface Evidence {
  field: string;
  quote: string;
}

export interface ExtractResult<T> {
  data: T;
  /** Model calls used, including retries after a validation failure. */
  attempts: number;
  /** Quotes the model gave that do not occur in the document: treat those fields with suspicion. */
  unverified: Evidence[];
  /** Fields with a value but no evidence quote at all. */
  missingEvidence: string[];
}

export const EXTRACT_SYSTEM_PROMPT = `You extract structured data from a document.
Rules:
- Use only information stated in the document. Never guess or use outside knowledge.
- If the document does not state a value, use null.
- Write dates as YYYY-MM-DD and numbers as plain numbers ("thirty (30) days" becomes 30).
- In "evidence", give one quote per non-null field, copied word for word from the document.
  Choose the sentence that states the value.`;

/**
 * Extracts data matching a Zod schema from a document.
 *
 * 1. The schema is converted to JSON Schema and passed to the model, whose decoding is constrained
 *    to it, so the reply is always well-formed JSON of the right shape.
 * 2. The reply is validated with Zod, which also checks what the grammar cannot (date ranges,
 *    integers, regexes). On failure the errors are shown to the model and it tries again.
 * 3. Every evidence quote is looked up in the document; quotes that are not there are reported.
 */
export async function extractStructured<S extends z.ZodType>(
  text: string,
  schema: S,
  model: JsonCompleter,
  { maxAttempts = 2 }: { maxAttempts?: number } = {},
): Promise<ExtractResult<z.infer<S>>> {
  const jsonSchema = z.toJSONSchema(schema);
  // Small models end a JSON string at the first `"` they copy, cutting quotes like
  // `(the "Agreement")` short. Single quotes need no escaping, and matching treats both alike.
  const document = text.replace(/["“”]/g, "'");
  const messages: Message[] = [
    { role: 'system', content: EXTRACT_SYSTEM_PROMPT },
    { role: 'user', content: `Document:\n<document>\n${document}\n</document>` },
  ];

  let lastError = '';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let raw: unknown;
    try {
      raw = await model.completeJson<unknown>(messages, jsonSchema);
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err; // the reply was not JSON at all
      lastError = `The reply was not valid JSON (${err.message}).`;
      messages.push({ role: 'user', content: `${lastError} Reply with JSON only.` });
      continue;
    }

    const parsed = schema.safeParse(raw);
    if (parsed.success) {
      return {
        data: parsed.data,
        attempts: attempt,
        unverified: findUnverified(parsed.data, text),
        missingEvidence: findMissingEvidence(parsed.data),
      };
    }

    // Feed the exact validation errors back: the model fixes a named field far more reliably
    // than it fixes a vague "try again".
    lastError = z.prettifyError(parsed.error);
    messages.push(
      { role: 'assistant', content: JSON.stringify(raw) },
      {
        role: 'user',
        content: `That JSON failed validation:\n${lastError}\nReturn the corrected JSON.`,
      },
    );
  }

  throw new HearthyError(`Extraction failed after ${maxAttempts} attempts:\n${lastError}`);
}

/** Evidence quotes that cannot be found in the document, after normalising case and spacing. */
export function findUnverified(data: unknown, text: string): Evidence[] {
  const evidence = (data as { evidence?: Evidence[] }).evidence ?? [];
  const haystack = normaliseForMatch(text);
  return evidence.filter(({ quote }) => {
    const needle = normaliseForMatch(quote);
    return needle === '' || !haystack.includes(needle);
  });
}

/** Top-level fields that hold a value (not null, not an empty list) but have no evidence entry. */
export function findMissingEvidence(data: unknown): string[] {
  const record = data as Record<string, unknown> & { evidence?: Evidence[] };
  const covered = new Set((record.evidence ?? []).map((e) => e.field));
  return Object.entries(record)
    .filter(([key]) => key !== 'evidence' && !covered.has(key))
    .filter(([, value]) => value !== null && !(Array.isArray(value) && value.length === 0))
    .map(([key]) => key);
}

/**
 * Lowercases, treats every kind of quote mark as "'" (the model is shown the document with double
 * quotes replaced) and collapses whitespace, as PDF line breaks fall mid-sentence.
 */
export function normaliseForMatch(s: string): string {
  return s
    .toLowerCase()
    .replace(/[‘’“”"]/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/^["' ]+|["' .]+$/g, '');
}

/**
 * Rough token count (about 4 characters per token for English). Used to refuse documents that
 * would not fit the context window: the model would silently see only part of them.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
