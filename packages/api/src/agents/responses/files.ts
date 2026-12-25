import type { TAttachment, TFile } from 'librechat-data-provider';

/** What a run's tools are still saving; a file that could not be saved comes back as `null`. */
export type ResponseFileWrites = readonly Promise<TAttachment | TFile | null>[];

/** A saved file on the reply that made it, as web chat stores it there. Its extracted text stays
 *  on the file's own record: a background run keeps its whole turn in one document. */
export type ResponseFile = Omit<Partial<TFile>, 'text' | 'file_id'> & Pick<TFile, 'file_id'>;

/** The saved files of a run. A failed write is left out; whoever awaits the writes reports it.
 *  `pending: 'skip'` leaves out the ones still being written, for a run that must not wait. */
export async function savedResponseFiles(
  writes: ResponseFileWrites,
  { pending = 'wait' }: { pending?: 'wait' | 'skip' } = {},
): Promise<ResponseFile[]> {
  const files: ResponseFile[] = [];
  const results = pending === 'wait' ? writes : writes.map((write) => Promise.race([write, null]));
  for (const result of await Promise.allSettled(results)) {
    if (result.status !== 'fulfilled' || !result.value) continue;
    if (!('file_id' in result.value) || !result.value.file_id) continue;
    const { text: _text, ...file } = result.value;
    files.push(file);
  }
  return files;
}

const fileId = (file: unknown): unknown =>
  file != null && typeof file === 'object' && 'file_id' in file ? file.file_id : undefined;

/** Adds the files of a later part of a run. Of a file written twice the later version counts,
 *  because only the version that is still stored can be read. */
export function mergeResponseFiles(earlier: readonly unknown[], later: ResponseFile[]): unknown[] {
  const rewritten = new Set<unknown>(later.map(({ file_id }) => file_id));
  return [...earlier.filter((file) => !rewritten.has(fileId(file))), ...later];
}
