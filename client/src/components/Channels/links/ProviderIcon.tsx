import { DiscordIcon, SlackIcon } from '@librechat/client';
import type { ChannelLinkProvider } from 'librechat-data-provider';

export default function ProviderIcon({ provider }: { provider: ChannelLinkProvider }) {
  if (provider === 'discord') {
    // The brand tile is the icon itself, so it carries no frame of its own.
    return (
      <span
        className="flex size-10 shrink-0 overflow-hidden rounded-lg [&_svg]:size-full"
        aria-hidden="true"
      >
        <DiscordIcon tile />
      </span>
    );
  }
  return (
    <span
      className="border-border-light bg-surface-secondary text-text-primary flex size-10 shrink-0 items-center justify-center rounded-lg border"
      aria-hidden="true"
    >
      <SlackIcon className="size-5" />
    </span>
  );
}
