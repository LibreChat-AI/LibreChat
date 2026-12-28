import type { ChannelLinkProvider } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** How to link an account, shown only while a workspace or bot can answer. */
export default function Hint({ provider }: { provider: ChannelLinkProvider }) {
  const localize = useLocalize();
  return (
    <p className={cn('text-text-secondary text-sm', provider === 'slack' && 'py-1')}>
      {localize(
        provider === 'slack'
          ? 'com_ui_channel_link_hint_slack'
          : 'com_ui_channel_link_hint_discord',
      )}
    </p>
  );
}
