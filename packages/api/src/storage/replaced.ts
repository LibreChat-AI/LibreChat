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
