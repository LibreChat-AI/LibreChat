import { useImageLoad } from '@librechat/client';
import { cn } from '~/utils';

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

/** Static frame even for an animated hash, so rows stay calm; 64 px covers a 32 px row at 2x. */
function iconURL(guildId: string, icon?: string): string | null {
  return icon ? `https://cdn.discordapp.com/icons/${guildId}/${icon}.webp?size=64` : null;
}

export default function ServerIcon({
  guildId,
  name,
  icon,
}: {
  guildId: string;
  name: string;
  icon?: string;
}) {
  const { src, showImage, isLoaded, imgRef, onLoad, onError } = useImageLoad(
    iconURL(guildId, icon),
  );
  return (
    <span
      aria-hidden="true"
      className="bg-surface-tertiary text-text-secondary relative flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-full text-xs font-medium select-none"
    >
      {(!showImage || !isLoaded) && initials(name)}
      {showImage && src != null && (
        <img
          ref={imgRef}
          src={src}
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
