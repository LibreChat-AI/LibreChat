import { readFile } from 'node:fs/promises';
import { logger } from '@librechat/data-schemas';
import { CacheKeys, fileConfig, FileSources, mergeFileConfig } from 'librechat-data-provider';
import type { Request, Response, RequestHandler } from 'express';
import type { AgentAvatar } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Readable } from 'node:stream';
import type { AgentPictures, StoredAgentAvatar } from '~/storage/replaced';
import {
  hasActiveFileFieldPolicy,
  contentFilterUninspectableResponse,
  getBlockedUninspectableFileField,
} from '~/protection/files';
import { contentFilterBlockResponse } from '~/middleware/contentFilter';
import { extractFileContent } from '~/protection/adapters/submissions';
import { getAgentListAvatarRefreshKey } from './listingAvatars';
import { pictureServiceFailure } from '~/files/upload/errors';
import { replaceAgentAvatar } from '~/storage/replaced';
import { isMissingStorageError } from '~/files/storage';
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
      } catch (error) {
        const { status, body } = pictureServiceFailure(error) ?? {
          status: 400,
          body: { error: 'Invalid image' },
        };
        return res.status(status).json(body);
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

type Storage = {
  getFileStrategy: (req: Request, options: { isAvatar: true }) => string;
  getStrategyFunctions: (source: string) => {
    processAvatar: (params: {
      buffer: Buffer;
      userId: string;
      tenantId?: string;
      agentId: string;
      manual: 'false';
    }) => Promise<string>;
    getDownloadStream: (req: Request, path: string) => Promise<Readable>;
    deleteFile: ReturnType<Replacement['getDeleter']>;
  };
  getAgent: (id: string) => ReturnType<Replacement['getAgent']>;
  getLogStores: (key: string) => { delete(key: string): Promise<unknown> };
};

/** The manual flag belongs to user pictures. A second question mark makes it part of the Firebase token. */
function agentURL(source: string, url: string): string {
  return source === FileSources.firebase ? url.replace(/\?manual=false$/, '') : url;
}

export function createAgentSaver(deps: Storage) {
  return async function saveAgent<T>(
    req: Request & { user: User },
    buffer: Buffer | undefined,
    agentId: string,
    fields: Record<string, unknown>,
    save: (data: Record<string, unknown> & { avatar?: AgentAvatar }) => Promise<T>,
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
      next: { filepath: agentURL(source, filepath), source },
      userId,
      tenantId,
      updateAgent: (data) => save({ ...fields, ...data }),
      getAgent: () => deps.getAgent(agentId),
      getDeleter: (source) => deps.getStrategyFunctions(source)?.deleteFile,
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

/** Gone or refused: the copy goes without a picture. An outage may pass, so it stays an error. */
function isUnreadable(error: unknown): boolean {
  if (isMissingStorageError(error)) return true;
  if (error == null || typeof error !== 'object') return false;
  const { name, status, statusCode, response, $metadata } = error as {
    name?: string;
    status?: number;
    statusCode?: number;
    response?: { status?: number };
    $metadata?: { httpStatusCode?: number };
  };
  if (name === 'NoSuchKey' || name === 'NotFound') return true;
  if ($metadata?.httpStatusCode === 404) return true;
  return [status, statusCode, response?.status, $metadata?.httpStatusCode].includes(403);
}

/** Use the saved source for reads and the current avatar destination for the new agent. */
export async function persistAgentWithCopiedAvatar<T>(
  req: Request & { user: User; config?: AppConfig },
  {
    avatar,
    sourceAgentId,
    agentId,
  }: { avatar?: AgentAvatar | null; sourceAgentId: string; agentId: string },
  deps: Storage & {
    pictures: Pick<AgentPictures, 'find'>;
    resizeAvatar: Parameters<typeof avatarForm>[2];
  },
  persist: (avatar: AgentAvatar | null | undefined) => Promise<T>,
): Promise<T> {
  const file = await deps.pictures.find(sourceAgentId, avatar, req.user.tenantId);
  if (!file) return persist(avatar);
  /* Bounds memory only: a limit lowered since the upload must not cost the copy its picture. */
  const limit = Math.max(
    mergeFileConfig(req.config?.fileConfig).avatarSizeLimit ?? 0,
    fileConfig.avatarSizeLimit,
  );
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    const { getDownloadStream } = deps.getStrategyFunctions(file.source);
    const stream = await getDownloadStream(req, agentURL(file.source, file.filepath));
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > limit) return persist(null);
      chunks.push(chunk);
    }
  } catch (error) {
    if (isUnreadable(error)) return persist(null);
    throw error;
  }
  let buffer: Buffer;
  try {
    buffer = await deps.resizeAvatar({ userId: req.user.id, input: Buffer.concat(chunks, size) });
  } catch {
    return persist(null);
  }
  return createAgentSaver(deps)(req, buffer, agentId, {}, (data) => persist(data.avatar));
}
