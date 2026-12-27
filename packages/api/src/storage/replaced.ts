import { logger } from '@librechat/data-schemas';
import { FileSources } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import { extractKeyFromS3Url, parseS3Key } from './s3/crud';
import { getSafeErrorMetadata } from '~/utils/errors';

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

/**
 * Persists a newly uploaded agent avatar before deleting the previous one.
 *
 * - Rejects before updating the agent or deleting the previous file when the replacement URL is missing.
 * - If saving the agent fails, leaves the previous avatar untouched and deletes the newly uploaded
 *   replacement only when the stored agent does not point to it.
 * - Only after the agent write succeeds, deletes the previous avatar (when distinct from the
 *   replacement); cleanup errors are logged and never turn a saved update into a failure.
 */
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
  deleteFileByFilter,
}: {
  req: unknown;
  agentId: string;
  previous?: StoredAgentAvatar | null;
  next: { filepath?: string | null; source: string };
  userId: string;
  tenantId?: string;
  updateAgent: (data: { avatar: { filepath: string; source: string } }) => Promise<TAgent | null>;
  getAgent?: () => Promise<{ avatar?: StoredAgentAvatar | null } | null>;
  getDeleter: (source: string) => AgentAvatarDeleter | null | undefined;
  deleteFileByFilter?: (filter: { user: string; filepath: string }) => Promise<unknown>;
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
        const current = getAgent ? await getAgent() : null;
        if (!isSameAgentAvatar(current?.avatar, nextAvatar)) {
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

  if (previous?.source && previous.filepath && !sameAsPrevious) {
    try {
      await getDeleter(previous.source)?.(req, {
        file_id: '',
        filepath: previous.filepath,
        user: userId,
        tenantId,
      });
      if (deleteFileByFilter) {
        await deleteFileByFilter({ user: userId, filepath: previous.filepath });
      }
    } catch (error) {
      logger.error(
        `[replaceAgentAvatar] Error deleting old avatar (${agentId})`,
        getSafeErrorMetadata(error),
      );
    }
  }

  return updatedAgent;
}
