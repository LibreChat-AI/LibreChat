import React, { useMemo } from 'react';
import type { TUser } from 'librechat-data-provider';
import { useAvatar, useImageLoad, normalizeImageSrc } from '~/hooks';
import { Skeleton } from './Skeleton';
import { cn, pxToRem } from '~/utils';
import { UserIcon } from '~/svgs';

export interface AvatarProps {
  user?: TUser;
  variant?: 'default' | 'neutral';
  size?: number;
  className?: string;
  alt?: string;
  showDefaultWhenEmpty?: boolean;
}

const Avatar: React.FC<AvatarProps> = ({
  user,
  variant,
  size = 32,
  className = '',
  alt,
  showDefaultWhenEmpty = true,
}) => {
  const avatarSrc = useAvatar(variant === 'neutral' ? null : user);
  const candidateSrc = useMemo(
    () => normalizeImageSrc(user?.avatar) ?? (avatarSrc || null),
    [user?.avatar, avatarSrc],
  );

  const { src, showImage, isLoaded, imgRef, onLoad, onError } = useImageLoad(candidateSrc);

  const isDecorative = alt === '';
  const hasExplicitAlt = typeof alt === 'string' && alt.trim().length > 0;
  const altText = useMemo(() => {
    if (alt !== undefined) {
      return alt;
    }
    const label = user?.name?.trim() || user?.username?.trim() || user?.email?.trim() || '';
    return label ? `${label}'s avatar` : 'Avatar';
  }, [alt, user?.name, user?.username, user?.email]);

  const dimension = pxToRem(size);

  if (showImage && src != null) {
    return (
      <div
        className="relative shrink-0 overflow-hidden rounded-full"
        style={{ width: dimension, height: dimension }}
      >
        {!isLoaded && <Skeleton className="absolute inset-0 rounded-full" aria-hidden="true" />}

        <img
          key={src}
          ref={imgRef}
          className={cn(
            'h-full w-full rounded-full object-cover',
            isLoaded ? 'opacity-100' : 'opacity-0',
            className,
          )}
          src={src}
          alt={altText}
          aria-hidden={isDecorative ? true : undefined}
          onLoad={onLoad}
          onError={onError}
        />
      </div>
    );
  }

  const name = variant === 'neutral' && (user?.name?.trim() || user?.username?.trim());
  if (name) {
    const words = name.split(/\s+/);
    const initials = [words[0], ...(words.length > 1 ? [words[words.length - 1]] : [])]
      .map((word) => Array.from(word)[0])
      .join('')
      .toUpperCase();
    return (
      <span
        className={cn(
          'bg-surface-active-alt text-text-secondary inline-flex shrink-0 items-center justify-center rounded-full text-xs font-medium',
          className,
        )}
        style={{ width: dimension, height: dimension }}
        role={isDecorative ? undefined : 'img'}
        aria-label={isDecorative ? undefined : altText}
        aria-hidden={isDecorative || undefined}
      >
        {initials}
      </span>
    );
  }

  if (showDefaultWhenEmpty) {
    return (
      <div
        style={{ width: dimension, height: dimension }}
        className={cn(
          'bg-avatar-fill text-avatar-text ring-avatar-edge/10 relative flex shrink-0 items-center justify-center rounded-full p-1 ring-1',
          className,
        )}
        role={hasExplicitAlt ? 'img' : undefined}
        aria-label={hasExplicitAlt ? alt : undefined}
        aria-hidden={hasExplicitAlt ? undefined : true}
      >
        <UserIcon />
      </div>
    );
  }

  return null;
};

export default Avatar;
