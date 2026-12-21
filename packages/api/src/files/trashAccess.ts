export function isFileMetadataPath(path: string): boolean {
  return /^\/(?:usage|trash(?:\/actions\/restore|\/[^/]+(?:\/restore)?)?)\/*$/i.test(path);
}

export function getDeletionCandidates<T>(
  ids: string[],
  getFiles: (
    filter: { file_id: { $in: string[] } },
    sort: null,
    select: null,
    limit: null,
    options: { includeTrashed: boolean },
  ) => Promise<T>,
): Promise<T> {
  return getFiles({ file_id: { $in: ids } }, null, null, null, { includeTrashed: true });
}

export function getActivePreview<T, Id>(
  fileId: string,
  recordId: Id,
  findFileById: (id: string, query: { _id: Id; trashedAt: null }) => Promise<T>,
): Promise<T> {
  return findFileById(fileId, { _id: recordId, trashedAt: null });
}
