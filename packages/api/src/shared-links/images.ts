import { logger } from '@librechat/data-schemas';
import type { ShareMethods } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { ServerRequest } from '~/types';
import { isValidSharedLinksCursor, MAX_SHARED_LINKS_PAGE_SIZE } from './http';

const DEFAULT_PAGE_SIZE = 50;

type Dependencies = Pick<ShareMethods, 'listSharedImages' | 'revokeSharedImage'>;

export function createSharedImageHandlers(deps: Dependencies): {
  list: (req: ServerRequest, res: Response) => Promise<Response>;
  revoke: (req: ServerRequest, res: Response) => Promise<Response>;
} {
  async function list(req: ServerRequest, res: Response): Promise<Response> {
    const user = req.user?.id;
    if (!user) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    const requested = Array.isArray(req.query.pageSize)
      ? req.query.pageSize[0]
      : req.query.pageSize;
    const cursor = Array.isArray(req.query.cursor) ? req.query.cursor[0] : req.query.cursor;
    const pageSize = Math.min(
      MAX_SHARED_LINKS_PAGE_SIZE,
      Math.max(1, (typeof requested === 'string' && parseInt(requested, 10)) || DEFAULT_PAGE_SIZE),
    );
    if (cursor && (typeof cursor !== 'string' || !isValidSharedLinksCursor(cursor, 'createdAt'))) {
      return res.status(400).json({ message: 'Invalid cursor' });
    }
    try {
      const page = await deps.listSharedImages(user, {
        pageSize,
        cursor: typeof cursor === 'string' ? cursor : undefined,
      });
      return res.status(200).json(page);
    } catch {
      logger.error('Error listing shared images');
      return res.status(500).json({ message: 'Error listing shared images' });
    }
  }

  async function revoke(req: ServerRequest, res: Response): Promise<Response> {
    const user = req.user?.id;
    if (!user) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    const { shareId, file_id: fileId } = req.params as Record<string, unknown>;
    if (typeof shareId !== 'string' || typeof fileId !== 'string') {
      return res.status(400).json({ message: 'Invalid share or image identifier' });
    }
    try {
      if (!(await deps.revokeSharedImage(user, shareId, fileId))) {
        return res.status(404).json({ message: 'Share or image not found' });
      }
      return res.status(200).json({ success: true });
    } catch {
      logger.error('Error revoking shared image');
      return res.status(500).json({ message: 'Error revoking shared image' });
    }
  }
  return { list, revoke };
}
