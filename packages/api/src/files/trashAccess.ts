import { logger } from '@librechat/data-schemas';
import type { RequestHandler } from 'express';

export function isFileMetadataPath(path: string): boolean {
  return /^\/(?:usage|trash(?:\/actions\/restore|\/[^/]+(?:\/restore)?)?)\/*$/i.test(path);
}

/** Reuse the owner- and tenant-scoped records hydrated by buildEndpointOption. */
export const validateAssistantAttachments: RequestHandler = async (req, res, next) => {
  const supplied = req.body.files;
  if (supplied == null) return next();
  if (!Array.isArray(supplied)) {
    res.sendStatus(400);
    return;
  }
  try {
    const active: { file_id: string; type: string }[] =
      (await req.body.endpointOption?.attachments) ?? [];
    const types = new Map(active.map((file) => [file.file_id, file.type]));
    if (supplied.some((file) => !file || !types.has(file.file_id))) {
      res.sendStatus(404);
      return;
    }
    req.body.files = supplied.map((file) => ({ ...file, type: types.get(file.file_id) }));
    next();
  } catch {
    logger.error('[assistants] Could not resolve attached files');
    res.sendStatus(500);
  }
};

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
