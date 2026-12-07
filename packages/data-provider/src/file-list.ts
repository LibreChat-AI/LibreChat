import type { FileListFilter, FileListPage, TFile } from './types/files';
import { FileContext, FileSources } from './types/files';

const sources = new Set<string>(Object.values(FileSources));
const contexts = new Set<string>(Object.values(FileContext));

function name(file: TFile): string | null {
  if (file.originalName) {
    return file.originalName;
  }
  const prefix = `${file.file_id}-`;
  if (
    file.context === FileContext.image_generation &&
    file.filename?.startsWith(prefix) &&
    file.filename.length > prefix.length
  ) {
    return file.filename.slice(prefix.length);
  }
  return file.filename ?? null;
}

function compare<T extends string | number>(a: T | null, b: T | null): number {
  if (a === b) return 0;
  return b === null || (a !== null && a > b) ? 1 : -1;
}

export function legacyFileListPage(
  list: TFile[],
  { search, source, context, sortBy, sortOrder }: FileListFilter,
): FileListPage {
  const needle = search?.toLowerCase();
  const files: TFile[] = [];
  const facets = {
    sources: new Set<string | null>(),
    contexts: new Set<string | null>(),
  };
  for (const file of list) {
    facets.sources.add(file.source ?? null);
    facets.contexts.add(file.context ?? null);
    if (source === 'unknown' ? sources.has(file.source ?? '') : source && file.source !== source) {
      continue;
    }
    if (
      context === FileContext.unknown
        ? file.context !== FileContext.unknown && contexts.has(file.context ?? '')
        : context && file.context !== context
    ) {
      continue;
    }
    if (
      needle &&
      !file.filename?.toLowerCase().includes(needle) &&
      !file.originalName?.toLowerCase().includes(needle)
    ) {
      continue;
    }
    files.push(file);
  }
  const direction = sortOrder === 'asc' ? 1 : -1;
  const key = (file: TFile) => {
    if (sortBy === 'filename') return name(file);
    if (sortBy === 'bytes') return file.bytes ?? null;
    if (file.updatedAt == null) return null;
    const time = new Date(file.updatedAt).getTime();
    return Number.isFinite(time) ? time : null;
  };
  // Precompute sort keys once, especially for date parsing on a large legacy list.
  const sorted = files
    .map((file) => ({ file, key: key(file) }))
    .sort(
      (a, b) =>
        direction *
        (compare(a.key, b.key) ||
          compare(a.file._id ?? a.file.file_id, b.file._id ?? b.file.file_id)),
    );
  return {
    files: sorted.map(({ file }) => file),
    nextCursor: null,
    total: files.length,
    facets: { sources: [...facets.sources], contexts: [...facets.contexts] },
  };
}
