import { useImageLoad } from '@librechat/client';
import type { DiscordApplicationSummary, DiscordGuildSummary } from 'librechat-data-provider';
import { cn } from '~/utils';

const cdn = 'https://cdn.discordapp.com';
/** Static frame even for an animated hash, so rows stay calm; 64 px covers a 32 px row at 2x. */
const image = (path: string) => `${cdn}/${path}.webp?size=64`;

export function serverImage(guild: DiscordGuildSummary): string | undefined {
  return guild.icon ? image(`icons/${guild.guildId}/${guild.icon}`) : undefined;
}

/** The application's icon, else its bot's avatar. */
export function appImage(app: DiscordApplicationSummary): string | undefined {
  if (app.icon) return image(`app-icons/${app.applicationId}/${app.icon}`);
  return app.avatar ? image(`avatars/${app.botUserId}/${app.avatar}`) : undefined;
}

/** Up to two leading characters, one per word, the way Discord labels a server without an icon. */
export function initials(name: string): string {
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => Array.from(word)[0] ?? '')
    .join('')
    .toUpperCase();
}

/** A Discord server or app image, with its initials in a neutral circle when there is none. */
export default function Icon({ src, name }: { src?: string; name: string }) {
  const { showImage, isLoaded, imgRef, onLoad, onError, ...state } = useImageLoad(src);
  return (
    <span
      aria-hidden="true"
      className="bg-surface-tertiary text-text-secondary relative flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-full text-xs font-medium select-none"
    >
      {(!showImage || !isLoaded) && initials(name)}
      {showImage && state.src != null && (
        <img
          ref={imgRef}
          src={state.src}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onLoad={onLoad}
          onError={onError}
          className={cn('absolute inset-0 size-full object-cover', !isLoaded && 'opacity-0')}
        />
      )}
    </span>
  );
}
