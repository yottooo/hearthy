import { PDFDocument, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { HearthyError } from '../src/errors.js';
import { chunkPages } from '../src/ingest/chunker.js';
import { extractDocumentText } from '../src/ingest/loader.js';
import { cleanPdfText, extractPdfPages } from '../src/ingest/pdf.js';

/** Builds a PDF in memory with one page per entry; an empty string makes a page with no text. */
async function makePdf(pages: string[][]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const lines of pages) {
    const page = doc.addPage([400, 400]);
    lines.forEach((line, i) => page.drawText(line, { x: 40, y: 350 - i * 20, size: 12, font }));
  }
  return doc.save();
}

describe('extractPdfPages', () => {
  it('returns the text of each page separately', async () => {
    const pdf = await makePdf([['Error E4 means the kettle is dry.'], ['Descale every month.']]);
    const pages = await extractPdfPages(pdf);
    expect(pages).toHaveLength(2);
    expect(pages[0]).toContain('Error E4 means the kettle is dry.');
    expect(pages[1]).toContain('Descale every month.');
  });

  it('leaves the caller’s bytes intact', async () => {
    const pdf = await makePdf([['Hello']]);
    const copy = pdf.slice();
    await extractPdfPages(pdf);
    expect(pdf).toEqual(copy);
  });

  it('rejects a PDF without a text layer, like a scan', async () => {
    const pdf = await makePdf([[], []]);
    await expect(extractPdfPages(pdf)).rejects.toThrow(/no text layer/);
  });

  it('turns unreadable bytes into a HearthyError', async () => {
    const garbage = new TextEncoder().encode('this is not a pdf');
    await expect(extractPdfPages(garbage)).rejects.toThrow(HearthyError);
  });
});

describe('cleanPdfText', () => {
  it('joins words hyphenated across lines', () => {
    expect(cleanPdfText('the agree-\nment ends')).toBe('the agreement ends');
  });

  it('keeps real hyphens and capitalised line starts', () => {
    expect(cleanPdfText('well-known')).toBe('well-known');
    expect(cleanPdfText('Clause-\nAppendix')).toBe('Clause-\nAppendix');
  });

  it('expands ligatures and collapses spacing', () => {
    expect(cleanPdfText('ﬁnal   terms \n\n\n\n next')).toBe('final terms\n\nnext');
  });
});

describe('chunkPages', () => {
  it('prefixes every chunk with its page number', () => {
    const chunks = chunkPages(['First page.', 'Second page.'], { size: 100, overlap: 10 });
    expect(chunks).toEqual(['[page 1] First page.', '[page 2] Second page.']);
  });
});

describe('extractDocumentText', () => {
  it('routes by extension', async () => {
    const pdf = await makePdf([['Page one'], ['Page two']]);
    const fromPdf = await extractDocumentText({ path: 'D:/a/Doc.PDF', bytes: pdf, sha256: '' });
    expect(fromPdf.pages).toHaveLength(2);
    expect(fromPdf.text).toContain('Page one');

    const bytes = new TextEncoder().encode('# Notes\nplain text');
    const fromMd = await extractDocumentText({ path: 'D:/a/notes.md', bytes, sha256: '' });
    expect(fromMd).toEqual({ text: '# Notes\nplain text', pages: null });
  });
});
