import { logger } from '@librechat/data-schemas';
import type { IMongoFile, SharedFileSnapshot } from '@librechat/data-schemas';
import type { NextFunction, Request, Response } from 'express';

export type LiveFile = Pick<
  Partial<IMongoFile>,
  | 'previewRevision'
  | 'bytes'
  | 'metadata'
  | 'text'
  | 'textFormat'
  | 'status'
  | 'previewError'
  | 'updatedAt'
>;

export type GetLiveFiles = (
  filter: { file_id: string; user: string | null },
  sort: null,
  select: Record<string, never>,
) => Promise<LiveFile[] | null>;

/** Whether the file still has the content it had when the chat was shared. */
export const isCurrentFile = (snapshot: SharedFileSnapshot, live: LiveFile): boolean =>
  (snapshot.previewRevision ?? null) === (live.previewRevision ?? null) &&
  (snapshot.sourceDispatchedAt == null ||
    snapshot.sourceDispatchedAt === live.metadata?.sourceDispatchedAt) &&
  (snapshot.bytes == null || live.bytes == null || snapshot.bytes === live.bytes);

interface Dependencies {
  isFileSnapshotKillSwitchActive: () => boolean;
  getSharedLinkFile: (
    shareId: string,
    fileId: string,
  ) => Promise<{
    file: SharedFileSnapshot | null;
    hasSnapshots: boolean;
    optedOut: boolean;
    owner: string | null;
  }>;
  backfillSharedLinkFiles: (
    shareId: string,
    fileId: string,
  ) => Promise<SharedFileSnapshot | SharedFileSnapshot[] | null>;
  getFiles: GetLiveFiles;
}

/** Bind shared previews and downloads to the original owner's live snapshot generation. */
export function createSharedFileResolver(
  deps: Dependencies,
): (
  req: Request & { shareFile?: SharedFileSnapshot; liveFile?: LiveFile },
  res: Response,
  next: NextFunction,
) => Promise<Response | void> {
  return async (req, res, next) => {
    try {
      if (deps.isFileSnapshotKillSwitchActive()) {
        return res.status(404).json({ message: 'Shared file access is disabled' });
      }
      const { shareId, file_id } = req.params;
      const { file, hasSnapshots, optedOut, owner } = await deps.getSharedLinkFile(
        shareId,
        file_id,
      );
      if (optedOut) return res.status(404).json({ message: 'File not found in shared link' });
      const snapshot =
        file ?? (!hasSnapshots ? await deps.backfillSharedLinkFiles(shareId, file_id) : null);
      if (!snapshot || Array.isArray(snapshot))
        return res.status(404).json({ message: 'File not found in shared link' });
      const files = await deps.getFiles({ file_id, user: owner ?? null }, null, {});
      const live = files?.[0];
      if (!live || !isCurrentFile(snapshot, live)) {
        return res.status(404).json({ message: 'File no longer available' });
      }
      req.shareFile = snapshot;
      req.liveFile = live;
      return next();
    } catch {
      logger.error('[shareFileAccess] Error resolving shared file');
      return res.status(500).json({ message: 'Error resolving shared file' });
    }
  };
}
