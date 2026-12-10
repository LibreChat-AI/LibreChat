import { DiscordIcon, SlackIcon } from '@librechat/client';
import type { ChannelLinkProvider } from 'librechat-data-provider';

export default function ProviderIcon({ provider }: { provider: ChannelLinkProvider }) {
  return (
    <span
      className="border-border-light bg-surface-secondary text-text-primary flex size-10 shrink-0 items-center justify-center rounded-lg border [&_svg]:size-5"
      aria-hidden="true"
    >
      {provider === 'slack' ? <SlackIcon /> : <DiscordIcon />}
    </span>
  );
}
