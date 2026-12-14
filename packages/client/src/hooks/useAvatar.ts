import { useMemo } from 'react';
import { createAvatar } from '@dicebear/core';
import { initials } from '@dicebear/collection';
import type { TUser } from 'librechat-data-provider';
import { normalizeImageSrc } from './useImageLoad';

const avatarCache: Record<string, string> = {};

/** The fields an avatar is drawn from; a whole `TUser` qualifies. */
export type AvatarUser = Pick<Partial<TUser>, 'name' | 'username' | 'avatar'>;

const useAvatar = (user: AvatarUser | null | undefined): string => {
  return useMemo(() => {
    const customAvatar = normalizeImageSrc(user?.avatar);
    if (customAvatar != null) {
      return customAvatar;
    }

    const { username, name } = user ?? {};
    const seed = name?.trim() || username?.trim();
    if (!seed) {
      return '';
    }

    if (avatarCache[seed]) {
      return avatarCache[seed];
    }

    const avatar = createAvatar(initials, {
      seed,
      fontFamily: ['Verdana'],
      fontSize: 36,
      backgroundType: ['solid'],
      backgroundColor: [
        'd81b60',
        '8e24aa',
        '5e35b1',
        '3949ab',
        'DB3733',
        '1B79CC',
        '027CB8',
        '008291',
        '008577',
        '58802F',
        '8A761D',
        '9C6D00',
        'B06200',
        'D1451A',
      ],
      textColor: ['ffffff'],
    });

    let avatarDataUri = '';
    try {
      avatarDataUri = avatar.toDataUri();
      if (avatarDataUri) {
        avatarCache[seed] = avatarDataUri;
      }
    } catch (error) {
      console.error('Failed to generate avatar:', error);
    }

    return avatarDataUri;
  }, [user]);
};

export default useAvatar;
