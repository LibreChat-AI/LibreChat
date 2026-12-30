import { logger } from '@librechat/data-schemas';
import { FileSources } from 'librechat-data-provider';
import type { AllMethods, AppConfig } from '@librechat/data-schemas';
import type { createStoredFileChecker } from './presence';
import type { getAgentS3AvatarKey } from './s3/crud';
import { extractKeyFromS3Url, parseS3Key } from './s3/crud';
import { getSafeErrorMetadata } from '~/utils/errors';
import { mapWithConcurrency } from '~/utils/promise';

/** The names LibreChat gives a user's avatar: an upload, or a hashed identity provider subject. */
const AVATAR_FILE_NAME = /^(?:avatar-\d+|[a-f0-9]{64})\.(?:png|gif|jpe?g|webp)$/;
const PLACEHOLDER_ORIGIN = 'http://local';

type AvatarDeleter = (
  req: { user: { id: string; tenantId?: string }; config?: AppConfig },
  file: { file_id: string; filepath: string; user: string; tenantId?: string },
) => Promise<unknown>;

type StoredPath = { pathname: string; relative: boolean };

type AvatarOwnership = {
  previous?: string | null;
  user: { id: string; tenantId?: string };
  config?: AppConfig;
  /** Where avatars are stored now; a relative `/images/` address is always local. */
  strategy: string;
  getDeleter: (source: string) => AvatarDeleter | null | undefined;
};

function readStoredPath(url: string): StoredPath | null {
  const relative = url.startsWith('/images/');
  if (!relative && !/^https?:\/\//i.test(url)) {
    return null;
  }
  try {
    return { pathname: new URL(url, PLACEHOLDER_ORIGIN).pathname, relative };
  } catch {
    return null;
  }
}

function isAvatarInUserFolder({ pathname }: StoredPath, userId: string): boolean {
  /** Firebase puts the whole object name in one URL segment, with its slashes encoded. */
  const segments = pathname.replace(/%2F/gi, '/').split('/');
  const [folder, name = ''] = segments.slice(-2);
  return folder === userId && AVATAR_FILE_NAME.test(name);
}

/**
 * Deletes the avatar file a user no longer points to. Only a file LibreChat wrote inside that
 * user's own avatar folder is deleted, never one `next` still names. A failure is logged and never
 * thrown.
 */
export async function deleteStoredAvatar({
  previous,
  next,
  user,
  config,
  strategy,
  getDeleter,
}: AvatarOwnership & { next?: string }): Promise<void> {
  try {
    const stored = previous ? readStoredPath(previous) : null;
    if (!previous || !stored || !isAvatarInUserFolder(stored, user.id)) {
      return;
    }
    if (next && readStoredPath(next)?.pathname === stored.pathname) {
      return;
    }
    const source = stored.relative ? FileSources.local : strategy;
    if (!stored.relative && source === FileSources.local) {
      return;
    }
    const isS3 = source === FileSources.s3 || source === FileSources.cloudfront;
    /** A sign-in picture is stored without a tenant prefix, so the key says which one it has. */
    const tenantId = isS3 ? parseS3Key(extractKeyFromS3Url(previous))?.tenantId : undefined;
    if (tenantId && tenantId !== user.tenantId) {
      return;
    }
    await getDeleter(source)?.(
      { user, config },
      {
        file_id: '',
        filepath: stored.relative ? stored.pathname : previous,
        user: user.id,
        ...(tenantId ? { tenantId } : {}),
      },
    );
  } catch (error) {
    logger.warn('[deleteReplacedAvatar] Previous avatar was not deleted', {
      userId: user.id,
      ...getSafeErrorMetadata(error),
    });
  }
}

/** Deletes `previous` once `next` is saved in its place; does nothing when nothing was saved. */
export async function deleteReplacedAvatar({
  next,
  ...params
}: AvatarOwnership & { next?: string | null | false }): Promise<void> {
  if (!next) {
    return;
  }
  await deleteStoredAvatar({ ...params, next });
}

export type StoredAgentAvatar = {
  filepath?: string | null;
  source?: string | null;
};

type AgentAvatarDeleter = (
  req: unknown,
  file: { file_id: string; filepath: string; user: string; tenantId?: string },
) => Promise<unknown>;

function getAvatarStoragePath(filepath: string): string {
  const stored = readStoredPath(filepath);
  if (stored) {
    return stored.pathname;
  }
  const queryIdx = filepath.indexOf('?');
  return queryIdx === -1 ? filepath : filepath.slice(0, queryIdx);
}

function isSameAgentAvatar(
  first?: StoredAgentAvatar | null,
  second?: StoredAgentAvatar | null,
): boolean {
  if (!first?.filepath || !second?.filepath || first.source !== second.source) {
    return false;
  }
  return getAvatarStoragePath(first.filepath) === getAvatarStoragePath(second.filepath);
}

type PictureState = { avatar?: StoredAgentAvatar | null };

/** A write can reject after committing, even after a later save moved the picture into history. */
export async function replaceAgentAvatar<TAgent>({
  req,
  agentId,
  previous,
  next,
  userId,
  tenantId,
  updateAgent,
  getAgent,
  getDeleter,
}: {
  req: unknown;
  agentId: string;
  previous?: StoredAgentAvatar | null;
  next: { filepath?: string | null; source: string };
  userId: string;
  tenantId?: string;
  updateAgent: (data: { avatar: { filepath: string; source: string } }) => Promise<TAgent | null>;
  getAgent: () => Promise<(PictureState & { versions?: PictureState[] }) | null>;
  getDeleter: (source: string) => AgentAvatarDeleter | null | undefined;
}): Promise<TAgent> {
  if (!next.filepath || !next.source) {
    throw new Error('Avatar upload returned no file path');
  }

  const nextAvatar = { filepath: next.filepath, source: next.source };
  const sameAsPrevious = isSameAgentAvatar(previous, nextAvatar);
  let updatedAgent: TAgent | null;

  try {
    updatedAgent = await updateAgent({ avatar: nextAvatar });
    if (!updatedAgent) {
      throw new Error('Failed to update agent avatar');
    }
  } catch (updateError) {
    if (!sameAsPrevious) {
      try {
        const current = await getAgent();
        if (
          !isSameAgentAvatar(current?.avatar, nextAvatar) &&
          !current?.versions?.some((v) => isSameAgentAvatar(v?.avatar, nextAvatar))
        ) {
          await getDeleter(nextAvatar.source)?.(req, {
            file_id: '',
            filepath: nextAvatar.filepath,
            user: userId,
            tenantId,
          });
        }
      } catch (cleanupError) {
        logger.error(
          `[replaceAgentAvatar] Error removing uncommitted replacement avatar (${agentId})`,
          getSafeErrorMetadata(cleanupError),
        );
      }
    }
    throw updateError;
  }

  return updatedAgent;
}

/** Host names have no case; the path after them does. */
function lowerOrigin(url: string): string {
  return url.replace(/^[a-z]+:\/\/[^/]+/i, (origin) => origin.toLowerCase());
}

/** Cloud URLs percent-encode the file name. */
function decodeName(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** The configured storage that agent pictures live in, supplied by the caller. */
export interface AgentPictureStorage {
  s3: { AWS_BUCKET_NAME?: string; AWS_REGION?: string; AWS_ENDPOINT_URL?: string };
  getS3AvatarKey: typeof getAgentS3AvatarKey;
  getCloudFrontConfig: () => { domain?: string } | null;
  getAzureContainerClient: () => Promise<{ url: string } | null>;
  getFirebaseStorage: () => { app: { options: { storageBucket?: string } } } | null;
  hasStoredFile: ReturnType<typeof createStoredFileChecker>;
  getDeleter: AvatarOwnership['getDeleter'];
}

export type AgentPictureFile = {
  filepath: string;
  source: string;
  user: string;
  tenantId?: string;
  key: string;
  owned: boolean;
  file_id: string;
};

/** Only files named for this agent and stored in the configured location are managed. */
async function findPicture(
  storage: AgentPictureStorage,
  agentId: string,
  avatar?: StoredAgentAvatar | null,
  tenantId?: string,
): Promise<AgentPictureFile | undefined> {
  const { filepath, source } = avatar ?? {};
  if (!source || typeof filepath !== 'string' || agentId.length > 128) return;
  const path = filepath.split(/[?#]/, 1)[0];
  const [user, file] = path.replace(/%2F/gi, '/').split('/').slice(-2);
  if (!file || !/^[\w-]{1,128}$/.test(user)) return;
  const name = source === FileSources.local ? file : decodeName(file);
  const prefix = `agent-${agentId}-avatar-`;
  if (!name.startsWith(prefix)) return;
  const number = /^(\d{1,22})\.[a-z0-9]{1,10}$/.exec(name.slice(prefix.length))?.[1];
  if (!number) return;
  const images = `/images/${user}/${file}`;
  let key = path;
  if (source === FileSources.local) {
    if (path !== images) return;
  } else if (source === FileSources.firebase) {
    const bucket = storage.getFirebaseStorage()?.app.options.storageBucket;
    const object = encodeURIComponent(`images/${user}/${name}`);
    if (!bucket || path !== `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${object}`) {
      return;
    }
  } else if (source === FileSources.azure_blob) {
    const container = await storage.getAzureContainerClient();
    if (!container || path !== container.url.split('?')[0] + images) return;
  } else if (source === FileSources.s3 || source === FileSources.cloudfront) {
    const { AWS_BUCKET_NAME: bucket, AWS_REGION: region, AWS_ENDPOINT_URL: endpoint } = storage.s3;
    const object = storage.getS3AvatarKey(path, agentId, tenantId);
    if (!bucket || !region || !object) return;
    key = object.storageKey;
    if (source === FileSources.cloudfront) {
      const domain = storage.getCloudFrontConfig()?.domain;
      if (!domain || !lowerOrigin(path).startsWith(lowerOrigin(domain.replace(/\/+$/, '') + '/'))) {
        return;
      }
    } else {
      const host = endpoint?.replace(/\/+$/, '') ?? `https://s3.${region}.amazonaws.com`;
      const bases = endpoint ? [host] : [host, 'https://s3.amazonaws.com'];
      const located = lowerOrigin(path);
      if (
        !bases.some(
          (base) =>
            located.startsWith(lowerOrigin(base + '/' + bucket + '/')) ||
            located.startsWith(lowerOrigin(base.replace('://', '://' + bucket + '.') + '/')),
        )
      ) {
        return;
      }
    }
  } else return;
  // Old timestamp-only names can be shared. New uploads have 13 timestamp digits plus 9 random digits.
  return { filepath, source, user, tenantId, key, owned: number.length === 22, file_id: '' };
}

/** Whether a restore should keep the current picture because the version's own file is gone. */
async function keepCurrentPicture(
  storage: AgentPictureStorage,
  req: { config?: AppConfig; user: { tenantId?: string } },
  agentId: string,
  avatar?: StoredAgentAvatar | null,
  current?: StoredAgentAvatar | null,
): Promise<boolean> {
  try {
    if (isSameAgentAvatar(avatar, current)) return false;
    const file = await findPicture(storage, agentId, avatar, req.user.tenantId);
    return file != null && !(await storage.hasStoredFile({ config: req.config }, file));
  } catch {
    // When storage is unavailable, restore the saved address as before.
    return false;
  }
}

/**
 * Picture deletions at once. This is background clean-up, bounded so that deleting one account
 * cannot flood storage; an admin has no reason to set it.
 */
const PICTURE_DELETE_CONCURRENCY = 4;

function cleanPictures(
  storage: AgentPictureStorage,
  config: AppConfig | undefined,
): NonNullable<Parameters<AllMethods['deleteUserAgents']>[1]> {
  return async (agents) => {
    const seen = new Set<string>();
    const pictures = agents.flatMap(({ id, tenantId, avatar, versions }) =>
      [{ avatar }, ...(versions ?? [])].map((state) => ({ id, tenantId, avatar: state?.avatar })),
    );
    await mapWithConcurrency(pictures, PICTURE_DELETE_CONCURRENCY, async (picture) => {
      const { id, tenantId, avatar } = picture;
      try {
        const file = await findPicture(storage, id, avatar, tenantId);
        if (!file?.owned || seen.has(file.key)) return;
        seen.add(file.key);
        await storage.getDeleter(file.source)?.(
          { user: { id: file.user, tenantId }, config },
          file,
        );
      } catch (error) {
        logger.warn(
          '[cleanAgentPictures] Could not remove agent picture',
          getSafeErrorMetadata(error),
        );
      }
    });
  };
}

export interface AgentPictures {
  find: (
    agentId: string,
    avatar?: StoredAgentAvatar | null,
    tenantId?: string,
  ) => Promise<AgentPictureFile | undefined>;
  keepCurrent: (
    req: { config?: AppConfig; user: { tenantId?: string } },
    agentId: string,
    avatar?: StoredAgentAvatar | null,
    current?: StoredAgentAvatar | null,
  ) => Promise<boolean>;
  clean: (config?: AppConfig) => NonNullable<Parameters<AllMethods['deleteUserAgents']>[1]>;
}

export function createAgentPictures(storage: AgentPictureStorage): AgentPictures {
  return {
    find: (agentId, avatar, tenantId) => findPicture(storage, agentId, avatar, tenantId),
    keepCurrent: (req, agentId, avatar, current) =>
      keepCurrentPicture(storage, req, agentId, avatar, current),
    clean: (config) => cleanPictures(storage, config),
  };
}
