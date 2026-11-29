import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { HearthyError } from '../errors.js';
import { extractPdfPages } from './pdf.js';

export const SUPPORTED_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.pdf']);
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.venv', '__pycache__']);

export interface SourceFile {
  /** Absolute path with forward slashes; the document's identity in the database. */
  path: string;
  bytes: Uint8Array;
  /** SHA-256 of the raw bytes, used to skip unchanged files. */
  sha256: string;
}

/**
 * Uppercases a Windows drive letter (`d:/x` → `D:/x`). On Windows the drive letter's case follows
 * whichever terminal started the process, so without this the same file gets two keys.
 * POSIX paths start with `/` and are returned unchanged.
 */
export function normaliseDriveLetter(p: string): string {
  return p.replace(/^([a-z]):/, (_, drive: string) => `${drive.toUpperCase()}:`);
}

/**
 * Normalises a path to an absolute, forward-slash form with an uppercase drive letter, so the same
 * file always gets the same key. Folder-name case (`d:/Projects` vs `d:/projects`) is not normalised.
 */
export function toDocumentPath(p: string): string {
  return normaliseDriveLetter(path.resolve(p).replaceAll('\\', '/'));
}

/** Shows a stored path relative to the working directory when it lives under it. */
export function displayPath(documentPath: string, cwd = process.cwd()): string {
  const relative = path.relative(cwd, documentPath);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative)
    ? relative.replaceAll('\\', '/')
    : documentPath;
}

/** Lists supported files under `target` (a file or a directory), skipping dependency/VCS folders. */
export async function findFiles(target: string): Promise<string[]> {
  const info = await stat(target).catch(() => {
    throw new HearthyError(`Path not found: ${target}`);
  });

  if (info.isFile()) {
    if (!SUPPORTED_EXTENSIONS.has(path.extname(target).toLowerCase())) {
      throw new HearthyError(
        `Unsupported file type: ${target} (supported: ${[...SUPPORTED_EXTENSIONS].join(', ')})`,
      );
    }
    return [toDocumentPath(target)];
  }

  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) await walk(full);
      } else if (
        entry.isFile() &&
        SUPPORTED_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
      ) {
        files.push(toDocumentPath(full));
      }
    }
  };
  await walk(target);
  return files.sort();
}

/**
 * Reads a file's bytes and hashes them. Hashing the raw bytes, not extracted text, lets ingest skip
 * an unchanged PDF before paying for text extraction.
 */
export async function readSource(documentPath: string): Promise<SourceFile> {
  const bytes = await readFile(documentPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { path: documentPath, bytes, sha256 };
}

export interface DocumentText {
  /** The whole document as one string. */
  text: string;
  /** Text per page for paged formats (PDF), so chunks can cite a page; null otherwise. */
  pages: string[] | null;
}

/** Turns a file's bytes into text according to its extension. */
export async function extractDocumentText(file: SourceFile): Promise<DocumentText> {
  if (path.extname(file.path).toLowerCase() === '.pdf') {
    const pages = await extractPdfPages(file.bytes);
    return { text: pages.join('\n\n'), pages };
  }
  return { text: new TextDecoder('utf-8').decode(file.bytes), pages: null };
}

/** Reads and extracts in one step, for callers that do not care about change detection. */
export async function loadDocument(documentPath: string): Promise<DocumentText> {
  return extractDocumentText(await readSource(documentPath));
}
