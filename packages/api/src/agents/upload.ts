import { readFile } from 'node:fs/promises';
import { logger } from '@librechat/data-schemas';
import { CacheKeys, mergeFileConfig } from 'librechat-data-provider';
import type { Request, Response, RequestHandler } from 'express';
import type { AppConfig } from '@librechat/data-schemas';
import type { StoredAgentAvatar } from '~/storage/replaced';
import {
  hasActiveFileFieldPolicy,
  contentFilterUninspectableResponse,
  getBlockedUninspectableFileField,
} from '~/protection/files';
import { contentFilterBlockResponse } from '~/middleware/contentFilter';
import { extractFileContent } from '~/protection/adapters/submissions';
import { getAgentListAvatarRefreshKey } from './listingAvatars';
import { replaceAgentAvatar } from '~/storage/replaced';
import { inspectContent } from '~/protection/runtime';
import { getSafeErrorMetadata } from '~/utils/errors';
import { removeStagedUpload } from '~/files/staging';

// Match the JSON parser in api/server/index.js for the serialized agent field.
export const agentFormLimit: number = 3 * 1024 * 1024;

/** Own the staged file from the end of parsing through authorization and the response. */
export function agentUpload(parse: RequestHandler): RequestHandler {
  return (req, res, next) => {
    parse(req, res, (error) => {
      const path = req.file?.path;
      if (path) {
        const remove = () => void removeStagedUpload(path).catch(() => undefined);
        if (res.destroyed) return remove();
        res.once('close', remove);
      }
      if (!error) return next();
      if (error.name === 'MulterError' || error.statusCode === 415) {
        const large = error.code === 'LIMIT_FIELD_VALUE' || error.code === 'LIMIT_FILE_SIZE';
        return res.status(large ? 413 : 400).json({ error: 'Invalid upload' });
      }
      next(error);
    });
  };
}

type Handler = (req: Request, res: Response) => Promise<unknown>;

/** File routes have already applied upload limits, tenant context and agent authorization.
 * Decode the form into the same handler used by ordinary JSON saves. */
export function avatarForm(
  handler: (req: Request, res: Response, avatar: Buffer) => Promise<unknown>,
  filterFile: (input: {
    req: Request;
    file: Express.Multer.File;
    image: true;
    isAvatar: true;
  }) => void,
  resize: (input: { userId: string; input: Buffer }) => Promise<Buffer>,
  sanitize?: (input: Record<string, unknown>) => Record<string, unknown>,
): Handler {
  return async (req: Request & { config?: AppConfig; user?: { id?: string } }, res: Response) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: 'No file uploaded' });
      }
      if (!req.user?.id) return res.sendStatus(401);
      const limit = mergeFileConfig(req.config?.fileConfig).avatarSizeLimit;
      if (limit != null && req.file.size > limit) {
        return res.status(413).json({ error: 'File too large' });
      }
      try {
        filterFile({ req, file: req.file, image: true, isAvatar: true });
      } catch {
        return res.status(400).json({ error: 'Invalid upload' });
      }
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
      if (sanitize) {
        try {
          req.body = sanitize(JSON.parse(req.body.agent));
        } catch {
          return res.status(400).json({ error: 'Invalid request data' });
        }
      }
      const input = await readFile(req.file.path);
      let buffer: Buffer;
      try {
        buffer = await resize({ userId: req.user.id, input });
      } catch {
        return res.status(400).json({ error: 'Invalid image' });
      }
      return await handler(req, res, buffer);
    } catch (error) {
      logger.error('[avatarForm] Avatar upload failed', getSafeErrorMetadata(error));
      return res.status(500).json({ message: 'An error occurred while updating the Agent Avatar' });
    }
  };
}

type Replacement = Parameters<typeof replaceAgentAvatar>[0];
type User = { id: string; tenantId?: string };

export function createAgentSaver(deps: {
  getFileStrategy: (req: Request, options: { isAvatar: true }) => string;
  getStrategyFunctions: (source: string) => {
    processAvatar: (params: {
      buffer: Buffer;
      userId: string;
      tenantId?: string;
      agentId: string;
      manual: 'false';
    }) => Promise<string>;
    deleteFile: ReturnType<Replacement['getDeleter']>;
  };
  getAgent: (id: string) => Promise<{ avatar?: StoredAgentAvatar } | null>;
  deleteFileByFilter: Replacement['deleteFileByFilter'];
  getLogStores: (key: string) => { delete(key: string): Promise<unknown> };
}) {
  return async function saveAgent<T>(
    req: Request & { user: User },
    buffer: Buffer | undefined,
    agentId: string,
    fields: Record<string, unknown>,
    save: (data: Record<string, unknown>) => Promise<T>,
    previous?: StoredAgentAvatar | null,
  ): Promise<T> {
    if (!buffer) return save(fields);
    const source = deps.getFileStrategy(req, { isAvatar: true });
    const { id: userId, tenantId } = req.user;
    const { processAvatar } = deps.getStrategyFunctions(source);
    const filepath = await processAvatar({ buffer, userId, manual: 'false', agentId, tenantId });
    const updated = await replaceAgentAvatar<T>({
      req,
      agentId,
      previous,
      next: { filepath, source },
      userId,
      tenantId,
      updateAgent: (data) => save({ ...fields, ...data }),
      getAgent: () => deps.getAgent(agentId),
      getDeleter: (source) => deps.getStrategyFunctions(source)?.deleteFile,
      deleteFileByFilter: deps.deleteFileByFilter,
    });
    try {
      const cache = deps.getLogStores(CacheKeys.S3_EXPIRY_INTERVAL);
      await cache.delete(getAgentListAvatarRefreshKey(req.user));
    } catch (error) {
      logger.error(
        '[/:agent_id/avatar] Error invalidating avatar refresh cache',
        getSafeErrorMetadata(error),
      );
    }
    return updated;
  };
}
