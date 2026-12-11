import { memo, useCallback } from 'react';
import {
  cn,
  pxToRem,
  UserIcon,
  useAvatar,
  useLocalize,
  useImageLoad,
  normalizeImageSrc,
} from '@librechat/client';
import type { NamedExoticComponent, ReactNode, SyntheticEvent } from 'react';
import type { IconProps } from './types';
import MessageEndpointIcon from './MessageEndpointIcon';
import { useMessagePartsHost } from '../../react/host';
import { useProtectedImage } from '../../react/parts/media';

type ResolvedAvatar = { type: 'image'; src: string } | { type: 'fallback' };

/**
 * Caches the resolved avatar decision per user ID.
 * Invalidated when `user.avatar` changes (e.g., settings upload).
 * Tracks currently failed image URLs so repeated turns skip duplicate failing fetches,
 * while evicting the prior URL when a user updates their avatar so later retries succeed.
 */
const avatarCache = new Map<
  string,
  { avatar: string; avatarSrc: string; resolved: ResolvedAvatar }
>();
const failedUrls = new Set<string>();

function resolveAvatar(userId: string, userAvatar: string, avatarSrc: string): ResolvedAvatar {
  const imgSrc = normalizeImageSrc(userAvatar) ?? normalizeImageSrc(avatarSrc);
  if (!userId) {
    return imgSrc != null ? { type: 'image', src: imgSrc } : { type: 'fallback' };
  }

  const cached = avatarCache.get(userId);
  if (cached && cached.avatar === userAvatar && cached.avatarSrc === avatarSrc) {
    return cached.resolved;
  }

  if (cached && cached.avatar !== userAvatar) {
    const previousSrc = normalizeImageSrc(cached.avatar) ?? normalizeImageSrc(cached.avatarSrc);
    if (previousSrc != null && previousSrc !== imgSrc) {
      failedUrls.delete(previousSrc);
    }
  }

  const resolved: ResolvedAvatar =
    imgSrc != null && !failedUrls.has(imgSrc)
      ? { type: 'image', src: imgSrc }
      : { type: 'fallback' };

  avatarCache.set(userId, { avatar: userAvatar, avatarSrc, resolved });
  return resolved;
}

function markAvatarFailed(userId: string, failedSrc: string): void {
  if (!userId) {
    return;
  }
  failedUrls.add(failedSrc);
  const cached = avatarCache.get(userId);
  if (cached && cached.resolved.type === 'image' && cached.resolved.src === failedSrc) {
    avatarCache.set(userId, { ...cached, resolved: { type: 'fallback' } });
  }
}

type UserAvatarProps = {
  /** The image's accessible name. */
  alt: string;
  size: number;
  avatar: string;
  avatarSrc: string;
  userId: string;
  username: string;
  hasUser: boolean;
  className?: string;
};

const UserAvatar: NamedExoticComponent<UserAvatarProps> = memo(
  ({
    size,
    avatar,
    avatarSrc,
    userId,
    username,
    alt,
    hasUser,
    className,
  }: UserAvatarProps): ReactNode => {
    const candidate = resolveAvatar(userId, avatar, avatarSrc);
    const candidateSrc = candidate.type === 'image' ? candidate.src : null;
    const image = useProtectedImage(candidateSrc ?? undefined);
    const { src, showImage, imgRef, onLoad, onError } = useImageLoad(
      image.failed ? null : image.url,
    );

    const handleError = useCallback(
      (event: SyntheticEvent<HTMLImageElement>) => {
        const eventSrc = event.currentTarget.getAttribute('src');
        if (src == null || (eventSrc != null && eventSrc !== src)) {
          return;
        }
        markAvatarFailed(userId, candidateSrc ?? src);
        onError(event);
      },
      [userId, src, candidateSrc, onError],
    );

    const dimension = pxToRem(size);
    const isDecorative = alt === '';
    const hasFallbackLabel = hasUser && !isDecorative;

    return (
      <div
        title={username}
        style={{ width: dimension, height: dimension }}
        className={cn(
          'relative flex shrink-0 items-center justify-center overflow-hidden rounded-full',
          className ?? '',
        )}
      >
        {showImage && src != null ? (
          <img
            key={src}
            ref={imgRef}
            className="h-full w-full rounded-full object-cover"
            src={src}
            alt={alt}
            aria-hidden={isDecorative ? true : undefined}
            onLoad={onLoad}
            onError={handleError}
          />
        ) : (
          <div
            role={hasFallbackLabel ? 'img' : undefined}
            aria-label={hasFallbackLabel ? alt : undefined}
            aria-hidden={hasFallbackLabel ? undefined : true}
            className="bg-avatar-fill text-avatar-text ring-avatar-edge/10 relative flex h-full w-full items-center justify-center rounded-full p-1 ring-1"
          >
            <UserIcon className="h-full w-full" />
          </div>
        )}
      </div>
    );
  },
);

UserAvatar.displayName = 'UserAvatar';

/** An author's icon: the signed-in user's avatar on their own messages, else the endpoint's. */
const Icon: NamedExoticComponent<IconProps> = memo((props: IconProps): ReactNode => {
  /** The host's user, which is nobody on a public share link: the icon then draws a plain glyph. */
  const user = useMessagePartsHost().useUser();
  const { size = 30, isCreatedByUser } = props;

  const avatarSrc = useAvatar(user);
  const localize = useLocalize();

  if (isCreatedByUser) {
    const username = user?.name?.trim() || user?.username?.trim() || localize('com_nav_user');
    return (
      <UserAvatar
        size={size}
        avatarSrc={avatarSrc}
        username={username}
        userId={user?.id ?? ''}
        avatar={user?.avatar ?? ''}
        hasUser={user != null}
        alt={localize('com_ui_avatar')}
        className={props.className}
      />
    );
  }
  return <MessageEndpointIcon {...props} />;
});

Icon.displayName = 'Icon';

export default Icon;
