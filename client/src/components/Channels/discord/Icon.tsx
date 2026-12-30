import { ESide, InfoHoverCard, useImageLoad } from '@librechat/client';
import type { DiscordApplicationSummary, DiscordGuildSummary } from 'librechat-data-provider';
import { CompactStatusDot } from '~/components/MCP/MCPServerStatusIcon';
import { cn } from '~/utils';

export type Tone = 'success' | 'warning' | 'neutral';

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

/** A Discord server or app image, with its initials when there is none, on the rounded square
 *  of an MCP server card (`MCPServerCard`), with its status at the bottom end. */
export default function Icon({
  src,
  name,
  status,
  app = false,
  boundary,
}: {
  src?: string;
  app?: boolean;
  boundary?: HTMLElement | null;
  name: string;
  status?: { tone: Tone; label: string };
}) {
  const { showImage, isLoaded, imgRef, onLoad, onError, ...state } = useImageLoad(src);
  const image = (
    <span
      aria-hidden="true"
      className={cn(
        'bg-surface-tertiary text-text-secondary relative flex shrink-0 items-center justify-center overflow-hidden rounded-lg font-medium select-none',
        app ? 'size-10 text-sm' : 'size-8 text-xs',
      )}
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
  if (!status) return image;
  return (
    <InfoHoverCard
      text={status.label}
      className="relative shrink-0"
      shape="tile"
      compact
      contentClassName="whitespace-pre-line"
      side={app ? ESide.Top : undefined}
      align={app ? 'start' : undefined}
      collisionBoundary={boundary}
      collisionPadding={app ? 24 : undefined}
    >
      {image}
      <span className="absolute end-0 bottom-0 flex" aria-hidden="true">
        <CompactStatusDot isInitializing={false} dialogTone={status.tone} />
      </span>
    </InfoHoverCard>
  );
}
