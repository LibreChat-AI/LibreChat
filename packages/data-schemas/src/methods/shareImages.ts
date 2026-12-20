import type {
  SharedImagesListParams,
  SharedImagesResponse,
  SharedImageItem,
} from 'librechat-data-provider';
import type { Model, QueryFilter } from 'mongoose';
import type { ISharedLink, SharedFileSnapshot } from '~/types';

interface Dependencies {
  getModel: () => Model<ISharedLink>;
  activeExpirationFilter: () => QueryFilter<ISharedLink>;
  cursorFilter: (cursor: string) => QueryFilter<ISharedLink>;
  encodeCursor: (share: ISharedLink, sortBy: string) => string;
  backfill: (shareId: string, user: string) => Promise<SharedFileSnapshot[] | null>;
}

/** Owner-scoped inventory and revocation. A page is limited by share count, not file count. */
export function createSharedImageMethods(deps: Dependencies): {
  listSharedImages: (user: string, params: SharedImagesListParams) => Promise<SharedImagesResponse>;
  revokeSharedImage: (user: string, shareId: string, fileId: string) => Promise<boolean>;
} {
  async function listSharedImages(
    user: string,
    { pageSize, cursor }: SharedImagesListParams,
  ): Promise<SharedImagesResponse> {
    const SharedLink = deps.getModel();
    const shares = await SharedLink.find(
      {
        user,
        snapshotFiles: { $ne: false },
        ...(cursor ? deps.cursorFilter(cursor) : {}),
        $and: [
          deps.activeExpirationFilter(),
          {
            $or: [
              { fileSnapshots: { $exists: false } },
              { fileSnapshots: { $exists: true, $ne: [] } },
            ],
          },
        ],
      },
      'shareId title conversationId fileSnapshots revokedFileIds createdAt',
    )
      .sort({ createdAt: -1, _id: -1 })
      .limit(pageSize + 1)
      .lean();
    const hasNextPage = shares.length > pageSize;
    const page = shares.slice(0, pageSize);
    const images = await Promise.all(
      page.map(async (share): Promise<SharedImageItem[]> => {
        const { shareId, createdAt } = share;
        if (!shareId || !createdAt) {
          throw new Error(
            'Shared image inventory contains a share without its identity or creation date',
          );
        }
        const snapshots = share.fileSnapshots ?? (await deps.backfill(shareId, user)) ?? [];
        const revoked = new Set(share.revokedFileIds ?? []);
        return snapshots
          .filter(
            (file) =>
              typeof file.type === 'string' &&
              file.type.startsWith('image/') &&
              !revoked.has(file.file_id),
          )
          .map((file) => ({
            file_id: file.file_id,
            filename: file.filename ?? file.file_id,
            width: file.width,
            height: file.height,
            shareId,
            shareTitle: share.title ?? '',
            conversationId: share.conversationId,
            createdAt,
          }));
      }),
    );
    return {
      images: images.flat(),
      nextCursor: hasNextPage ? deps.encodeCursor(page[page.length - 1], 'createdAt') : null,
      hasNextPage,
    };
  }

  /** A non-image (or arbitrary, never-shared id) must not grow the revocation set. */
  async function revokeSharedImage(
    user: string,
    shareId: string,
    fileId: string,
  ): Promise<boolean> {
    const result = await deps.getModel().updateOne(
      {
        shareId,
        user,
        $and: [
          deps.activeExpirationFilter(),
          {
            $or: [
              { fileSnapshots: { $elemMatch: { file_id: fileId, type: /^image\// } } },
              { revokedFileIds: fileId },
            ],
          },
        ],
      },
      {
        $pull: { fileSnapshots: { file_id: fileId } },
        $addToSet: { revokedFileIds: fileId },
        $inc: { __v: 1 },
      },
    );
    return result.matchedCount > 0;
  }
  return { listSharedImages, revokeSharedImage };
}
