import { Readable } from 'node:stream';
import { FileSources, PermissionBits, ResourceType } from 'librechat-data-provider';
import type { ContainerClient } from '@azure/storage-blob';
import type { Request, Response } from 'express';
import { getSafeErrorMetadata } from '~/utils/errors';
import { pipeToResponse } from '~/utils/streams';

type Identity = string | { toString(): string } | null | undefined;
type File = { source?: string; filepath?: string; type?: string; tenantId?: Identity };
type User = { avatar?: string; tenantId?: Identity };
type Agent = {
  _id: Identity;
  author?: Identity;
  tenantId?: Identity;
  avatar?: File | null;
};
type PrivateRequest = Request & {
  fileAccess?: { file: File };
};

const viewerId = (req: PrivateRequest): string | null =>
  req.user && 'id' in req.user && req.user.id != null ? String(req.user.id) : null;
const viewerTenant = (req: PrivateRequest): Identity => {
  const tenant = req.user && 'tenantId' in req.user ? req.user.tenantId : undefined;
  return typeof tenant === 'string' || tenant == null ? tenant : undefined;
};
const viewerRole = (req: PrivateRequest): string | undefined =>
  req.user && 'role' in req.user && typeof req.user.role === 'string' ? req.user.role : undefined;
type Dependencies = {
  isPrivate: () => boolean;
  getContainer: () => Promise<Pick<ContainerClient, 'url' | 'getBlockBlobClient'> | null>;
  getUser: (id: string) => Promise<User | null>;
  getAgent: (id: string) => Promise<Agent | null>;
  checkPermission: (input: {
    userId: string;
    role?: string;
    resourceType: ResourceType.AGENT;
    resourceId: Identity;
    requiredPermission: PermissionBits.VIEW;
  }) => Promise<boolean>;
  log: (error: ReturnType<typeof getSafeErrorMetadata>) => void;
};

const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);
const id = (value: Identity): string | null => (value == null ? null : String(value));

function blobPath(path: string, endpoint: string): string | null {
  try {
    const url = new URL(path);
    const base = new URL(endpoint);
    const prefix = base.pathname.replace(/\/+$/, '');
    if (
      !['http:', 'https:'].includes(base.protocol) ||
      url.origin !== base.origin ||
      base.username ||
      base.password ||
      base.hash ||
      url.username ||
      url.password ||
      url.hash ||
      !url.pathname.startsWith(`${prefix}/`)
    )
      return null;
    const segments = url.pathname
      .slice(prefix.length + 1)
      .split('/')
      .map(decodeURIComponent);
    if (
      segments.some(
        (part) =>
          !part ||
          part === '.' ||
          part === '..' ||
          part.includes('\\') ||
          [...part].some((char) => char.charCodeAt(0) <= 31 || char.charCodeAt(0) === 127),
      )
    )
      return null;
    return segments.join('/');
  } catch {
    return null;
  }
}

/** Call only behind the files router's JWT guard; file requests also require fileAccess. */
export function createAzurePrivateHandlers(deps: Dependencies) {
  const deny = (res: Response) => res.status(404).send('Not found');
  const avatarType = (path: string): string | null => {
    const extension = new URL(path).pathname.split('/').pop()?.split('.').pop()?.toLowerCase();
    if (extension === 'jpg') return 'image/jpeg';
    if (extension && imageTypes.has(`image/${extension}`)) return `image/${extension}`;
    return null;
  };
  const send = async (
    file: File | undefined | null,
    res: Response,
    avatar = false,
  ): Promise<void> => {
    if (
      !deps.isPrivate() ||
      file?.source !== FileSources.azure_blob ||
      typeof file.filepath !== 'string' ||
      (!avatar && !imageTypes.has(file.type ?? ''))
    ) {
      deny(res);
      return;
    }
    try {
      const container = await deps.getContainer();
      if (!container) {
        deny(res);
        return;
      }
      const path = blobPath(file.filepath, container.url);
      if (!path) {
        deny(res);
        return;
      }
      const response = await container.getBlockBlobClient(path).download();
      const stream = response.readableStreamBody;
      if (!stream) throw new Error('Azure blob stream unavailable');
      if (!(stream instanceof Readable)) throw new Error('Unsupported Azure blob stream');
      const type = avatar ? avatarType(file.filepath) : file.type;
      if (
        !type ||
        !imageTypes.has(type) ||
        (response.contentType &&
          imageTypes.has(response.contentType) &&
          response.contentType !== type)
      ) {
        stream.destroy();
        deny(res);
        return;
      }
      res.setHeader('Content-Type', type);
      res.setHeader('Content-Disposition', 'inline');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      pipeToResponse(stream, res, (error) => deps.log(getSafeErrorMetadata(error)));
    } catch (error) {
      deps.log(getSafeErrorMetadata(error));
      if (!res.headersSent) res.status(502).send('Image unavailable');
      else res.destroy();
    }
  };
  const file = (req: PrivateRequest, res: Response): Promise<void> => {
    if (!viewerId(req) || !req.fileAccess?.file) {
      deny(res);
      return Promise.resolve();
    }
    return send(req.fileAccess.file, res);
  };
  const user = async (req: PrivateRequest, res: Response): Promise<void> => {
    const current = viewerId(req);
    if (!deps.isPrivate() || !current) {
      deny(res);
      return;
    }
    try {
      const record = await deps.getUser(req.params.user_id);
      if (
        !record ||
        (id(record.tenantId) && id(record.tenantId) !== id(viewerTenant(req))) ||
        (req.params.user_id !== current && !id(record.tenantId))
      ) {
        deny(res);
        return;
      }
      if (record.avatar) {
        const container = await deps.getContainer();
        const path = container && blobPath(record.avatar, container.url);
        if (!path || !path.split('/').includes(req.params.user_id)) {
          deny(res);
          return;
        }
      }
      await send(
        record.avatar ? { source: FileSources.azure_blob, filepath: record.avatar } : null,
        res,
        true,
      );
    } catch (error) {
      deps.log(getSafeErrorMetadata(error));
      res.status(500).send('Image unavailable');
    }
  };
  const agent = async (req: PrivateRequest, res: Response): Promise<void> => {
    const current = viewerId(req);
    if (!deps.isPrivate() || !current) {
      deny(res);
      return;
    }
    try {
      const record = await deps.getAgent(req.params.agent_id);
      if (!record || (id(record.tenantId) && id(record.tenantId) !== id(viewerTenant(req)))) {
        deny(res);
        return;
      }
      if (
        id(record.author) !== current &&
        (!record._id ||
          !(await deps.checkPermission({
            userId: current,
            role: viewerRole(req),
            resourceType: ResourceType.AGENT,
            resourceId: record._id,
            requiredPermission: PermissionBits.VIEW,
          })))
      ) {
        deny(res);
        return;
      }
      await send(record.avatar, res, true);
    } catch (error) {
      deps.log(getSafeErrorMetadata(error));
      res.status(500).send('Image unavailable');
    }
  };
  return { file, user, agent };
}
