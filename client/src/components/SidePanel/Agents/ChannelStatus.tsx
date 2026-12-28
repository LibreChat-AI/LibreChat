import { isSlackAppVerified } from 'librechat-data-provider';
import type { AgentChannel } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const statusLabels: Record<AgentChannel['status'], TranslationKeys> = {
  pending_install: 'com_ui_channels_pending',
  active: 'com_ui_channels_active',
  disabled: 'com_ui_channels_disabled',
  deleting: 'com_ui_channels_deleting',
};

export const statusColors: Record<AgentChannel['status'], string> = {
  pending_install: 'bg-status-warning',
  active: 'bg-status-success',
  disabled: 'bg-status-neutral',
  deleting: 'bg-status-info',
};

/** An active connection runs for nobody until Slack vouches for its app. */
export function needsAttention(channel: AgentChannel): boolean {
  return channel.status === 'active' && channel.slack != null && !isSlackAppVerified(channel);
}

function statusColor(status: AgentChannel['status'], attention: boolean): string {
  return attention ? 'bg-status-warning' : statusColors[status];
}

export function channelColor(channel: AgentChannel): string {
  return statusColor(channel.status, needsAttention(channel));
}

export function statusDot(status: AgentChannel['status'], attention = false) {
  return cn(
    'ring-surface-primary absolute -end-0.5 -bottom-0.5 size-2.5 rounded-full ring-2',
    statusColor(status, attention),
  );
}

export default function ChannelStatus({
  status,
  attention = false,
  pendingLabel = 'com_ui_channels_pending',
  className,
  dot = true,
}: {
  status: AgentChannel['status'];
  /** Shown in place of the status, see `needsAttention`. */
  attention?: boolean;
  pendingLabel?: TranslationKeys;
  className?: string;
  /** Off where the status dot is already drawn elsewhere, such as on the row's icon. */
  dot?: boolean;
}) {
  const localize = useLocalize();
  let label = status === 'pending_install' ? pendingLabel : statusLabels[status];
  if (attention) label = 'com_ui_channel_links_attention';
  return (
    <span
      className={cn(
        'text-text-secondary inline-flex shrink-0 items-center gap-1.5 text-xs',
        className,
      )}
    >
      {dot && (
        <span
          aria-hidden="true"
          className={`size-1.5 rounded-full ${statusColor(status, attention)}`}
        />
      )}
      {localize(label)}
    </span>
  );
}
