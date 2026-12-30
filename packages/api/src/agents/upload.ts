import { logger } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { StoredAgentAvatar } from '~/storage/replaced';
import {
  hasActiveFileFieldPolicy,
  contentFilterUninspectableResponse,
  getBlockedUninspectableFileField,
} from '~/protection/files';
import { contentFilterBlockResponse } from '~/middleware/contentFilter';
import { extractFileContent } from '~/protection/adapters/submissions';
import { inspectContent } from '~/protection/runtime';
import { getSafeErrorMetadata } from '~/utils/errors';
import { removeStagedUpload } from '~/files/staging';

type Handler = (req: Request, res: Response) => Promise<unknown>;

/** File routes have already applied upload limits, tenant context and agent authorization.
 * Decode the form into the same handler used by ordinary JSON saves. */
export function avatarForm(
  handler: Handler,
  filterFile: (input: {
    req: Request;
    file: Express.Multer.File;
    image: true;
    isAvatar: true;
  }) => void,
  mode: 'avatar' | 'agent',
): Handler {
  return async (req: Request & { config?: AppConfig }, res: Response) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: 'No file uploaded' });
      }
      filterFile({ req, file: req.file, image: true, isAvatar: true });
      const filters = req.config?.filters;
      if (hasActiveFileFieldPolicy(filters, ['name', 'content'])) {
        const finding = inspectContent(extractFileContent({ name: req.file.originalname }), {
          filters,
        });
        if (finding != null) {
          return res.status(400).json(contentFilterBlockResponse(finding));
        }
        const blocked = getBlockedUninspectableFileField(filters, ['content']);
        if (blocked != null) {
          return res.status(400).json(contentFilterUninspectableResponse(blocked));
        }
      }
      if (mode === 'avatar') return await handler(req, res);
      try {
        req.body = JSON.parse(req.body.agent);
      } catch {
        return res.status(400).json({ error: 'Invalid request data' });
      }
      return await handler(req, res);
    } catch (error) {
      logger.error('[avatarForm] Avatar upload failed', getSafeErrorMetadata(error));
      return res.status(500).json({ message: 'An error occurred while updating the Agent Avatar' });
    } finally {
      if (req.file) await removeStagedUpload(req.file.path).catch(() => undefined);
    }
  };
}

type Avatar = { avatar: { filepath: string; source: string } };

/** Process an upload only once the agent write has passed validation. One database
 * write records the fields and picture together, including on initial creation. */
export function saveWithAgentAvatar<T>(
  req: Request,
  id: string,
  previous: StoredAgentAvatar | undefined | null,
  fields: Record<string, unknown>,
  save: (data: Record<string, unknown>) => Promise<T>,
  upload: (
    req: Request,
    id: string,
    previous: StoredAgentAvatar | undefined | null,
    persist: (data: Avatar) => Promise<T>,
  ) => Promise<T>,
): Promise<T> {
  if (!req.file) return save(fields);
  return upload(req, id, previous, (data) => save({ ...fields, ...data }));
}
