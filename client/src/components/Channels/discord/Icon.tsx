import { TooltipAnchor, useImageLoad } from '@librechat/client';
import type { DiscordApplicationSummary, DiscordGuildSummary } from 'librechat-data-provider';
import { statusColors } from '~/components/SidePanel/Agents/ChannelStatus';
import { cn } from '~/utils';

export type Tone = 'success' | 'warning' | 'neutral';

/** The Slack connection colors, so a Discord dot means what a Slack dot means. */
const DOT: Record<Tone, string> = {
  success: statusColors.active,
  warning: statusColors.pending_install,
  neutral: statusColors.disabled,
};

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

/** The Slack connection dot. It names the state on hover and focus, as the usage ring does
 *  (`UsageRing`), and is focusable so keyboard users reach the same words. */
export function Dot({ tone, label, className }: { tone: Tone; label: string; className?: string }) {
  return (
    <TooltipAnchor
      description={label}
      render={
        <span
          role="img"
          tabIndex={0}
          aria-label={label}
          className={cn(
            'ring-surface-dialog size-3 shrink-0 rounded-full ring-2',
            DOT[tone],
            className,
          )}
        />
      }
    />
  );
}

/** A Discord server or app image, with its initials when there is none, on the rounded square
 *  of an MCP server card (`MCPServerCard`), with its `Dot` at the bottom end. */
export default function Icon({
  src,
  name,
  status,
}: {
  src?: string;
  name: string;
  status?: { tone: Tone; label: string };
}) {
  const { showImage, isLoaded, imgRef, onLoad, onError, ...state } = useImageLoad(src);
  const image = (
    <span
      aria-hidden="true"
      className="bg-surface-tertiary text-text-secondary relative flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg text-xs font-medium select-none"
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
    <span className="relative shrink-0">
      {image}
      <Dot {...status} className="absolute -end-0.5 -bottom-0.5" />
    </span>
  );
}
