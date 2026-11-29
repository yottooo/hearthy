import { extractText, getDocumentProxy } from 'unpdf';
import { HearthyError } from '../errors.js';

/**
 * Extracts the text layer of a PDF, one string per page. Pages are kept apart so chunks can carry
 * their page number. Throws a HearthyError for files that cannot be read or have no text at all.
 */
export async function extractPdfPages(bytes: Uint8Array): Promise<string[]> {
  let pages: string[];
  try {
    // pdf.js may detach the buffer it is given, so hand it a copy and keep the caller's bytes intact.
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    ({ text: pages } = await extractText(pdf, { mergePages: false }));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new HearthyError(`could not read PDF (${reason})`, { cause: err });
  }

  const cleaned = pages.map(cleanPdfText);
  if (cleaned.every((page) => page === '')) {
    // A scanned PDF is a stack of images: there is nothing to extract without OCR.
    throw new HearthyError('no text layer (scanned PDF?); OCR is not supported');
  }
  return cleaned;
}

/**
 * Undoes the most common PDF text artefacts: words hyphenated across a line break, runs of spaces
 * left by justified text, and ligature glyphs such as "ﬁ".
 */
export function cleanPdfText(text: string): string {
  return text
    .normalize('NFKC') // "ﬁ" → "fi", "ﬀ" → "ff", non-breaking spaces → spaces
    .replace(/\r\n?/g, '\n')
    .replace(/(\p{L})-\n(\p{Ll})/gu, '$1$2') // "agree-\nment" → "agreement"
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
