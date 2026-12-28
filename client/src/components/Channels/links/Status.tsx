import { Chip, InfoHoverCard } from '@librechat/client';
import { Ban, Clock, TimerOff, CircleCheck, CircleMinus, TriangleAlert } from 'lucide-react';
import type { ChannelProviderSummary, ChannelProviderLink } from 'librechat-data-provider';
import type { LucideIcon } from 'lucide-react';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';

type Tone = 'success' | 'warning' | 'error' | 'neutral';
type Kind = ChannelProviderSummary['status'] | ChannelProviderLink['state'] | 'soon';

export const kinds: Record<Kind, { tone: Tone; icon: LucideIcon; label: TranslationKeys }> = {
  active: { tone: 'success', icon: CircleCheck, label: 'com_ui_channel_link_active' },
  attention: { tone: 'warning', icon: TriangleAlert, label: 'com_ui_channel_links_attention' },
  inactive: { tone: 'neutral', icon: CircleMinus, label: 'com_ui_channel_links_inactive' },
  soon: { tone: 'warning', icon: Clock, label: 'com_ui_channel_links_soon' },
  pending: { tone: 'warning', icon: Clock, label: 'com_ui_channel_link_status_accepted' },
  unavailable: {
    tone: 'error',
    icon: TriangleAlert,
    label: 'com_ui_channels_workspace_unavailable_status',
  },
  expired: { tone: 'error', icon: TimerOff, label: 'com_ui_channel_link_status_expired' },
  revoked: { tone: 'neutral', icon: Ban, label: 'com_ui_channel_link_revoked_status' },
};

const reasons: Partial<Record<NonNullable<ChannelProviderLink['reason']>, TranslationKeys>> = {
  binding_changed: 'com_ui_channel_links_reason_binding_changed',
  access_revoked: 'com_ui_channel_links_reason_access_revoked',
  server_disconnected: 'com_ui_channel_links_reason_server_disconnected',
  provider_disabled: 'com_ui_channel_links_reason_provider_disabled',
  unknown: 'com_ui_channel_links_reason_unknown',
};

/** Icon and text, never color alone. An unavailable link explains itself on hover or focus,
 *  and to a screen reader through the same sentence kept in the pill. */
export default function Status({
  kind,
  reason,
}: {
  kind: Kind;
  reason?: ChannelProviderLink['reason'];
}) {
  const localize = useLocalize();
  const { tone, icon: Icon, label } = kinds[kind];
  const leading = <Icon className="size-3 shrink-0" aria-hidden="true" />;
  if (kind !== 'unavailable')
    return (
      <Chip tone={tone} leading={leading} className="shrink-0">
        {localize(label)}
      </Chip>
    );
  const why = localize(reasons[reason ?? 'unknown'] ?? 'com_ui_channel_links_reason_unknown');
  return (
    <span className="inline-flex items-center gap-1">
      <Chip tone={tone} leading={leading} className="shrink-0">
        {localize(label)}
        <span className="sr-only">. {why}</span>
      </Chip>
      <InfoHoverCard icon="info" label={localize(label)} text={why} />
    </span>
  );
}
