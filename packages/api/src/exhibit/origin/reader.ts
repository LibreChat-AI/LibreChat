import path from 'node:path';
import { readdir, readFile } from 'node:fs/promises';

const ENTRY = 'src/exhibit/reader/main.tsx';

/** The built page that shows documents and diagrams, see `client/vite.exhibit.config.ts`. */
export interface ReaderBundle {
  entry: string;
  styles: string[];
  /** A file of the bundle, or nothing. Names carry a hash, so a file never changes. */
  read: (name: string) => Promise<Buffer | undefined>;
}

const isStyles = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((name) => typeof name === 'string');

function parseEntry(manifest: string): Pick<ReaderBundle, 'entry' | 'styles'> {
  const parsed: Record<string, { file?: unknown; css?: unknown } | undefined> =
    JSON.parse(manifest);
  const { file, css = [] } = parsed[ENTRY] ?? {};
  if (typeof file !== 'string' || !isStyles(css)) {
    throw new Error('[exhibit] The reader build has no entry');
  }
  return { entry: file, styles: css };
}

/** Only names found in the directory at the start are ever read, so no request picks a path. */
export async function loadReaderBundle(directory: string): Promise<ReaderBundle> {
  const [manifest, names] = await Promise.all([
    readFile(path.join(directory, 'manifest.json'), 'utf8'),
    readdir(directory),
  ]);
  const known = new Set(names);
  return {
    ...parseEntry(manifest),
    read: async (name) => (known.has(name) ? readFile(path.join(directory, name)) : undefined),
  };
}
