import { useRef, useEffect } from 'react';
import { Button, ESide, InfoHoverCard } from '@librechat/client';
import type { ChannelProviderLink } from 'librechat-data-provider';
import Confirm from '~/components/Nav/SettingsTabs/Integrations/Confirm';
import { CompactStatusDot } from '~/components/MCP/MCPServerStatusIcon';
import Initials from '~/components/Nav/Settings/Initials';
import Status, { kinds } from './Status';
import { useLocalize } from '~/hooks';

const date = (ms: number) => new Date(ms).toLocaleDateString(undefined, { dateStyle: 'medium' });

interface RowProps {
  link: ChannelProviderLink;
  boundary: HTMLElement | null;
  label: string;
  provider: string;
  scope?: string;
  confirming: boolean;
  busy: boolean;
  /** What else goes with the link, said while asking for the confirmation. */
  consequence?: string;
  /** Registers the Unlink button, so the dialog can move focus to it after a revocation. */
  register: (node: HTMLButtonElement | null) => void;
  onAsk: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}

export default function Row({
  link,
  boundary,
  label,
  provider,
  scope,
  confirming,
  busy,
  consequence,
  register,
  onAsk,
  onCancel,
  onConfirm,
}: RowProps) {
  const localize = useLocalize();
  const name = scope ? `${label}, ${scope}` : label;
  const askRef = useRef<HTMLButtonElement | null>(null);
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current && !confirming && link.state !== 'revoked') askRef.current?.focus();
    asked.current = confirming;
  }, [confirming, link.state]);
  const active = link.state === 'active';
  const revoked = link.state === 'revoked';
  const remaining = link.expiresAtMs - Date.now();
  const expired = link.state === 'expired' || (active && remaining <= 0);
  // A display hint only. The server decides whether the link still works.
  const soon = active && !expired && remaining <= 7 * 86400000;
  let kind: keyof typeof kinds = link.state;
  if (expired) kind = 'expired';
  else if (soon) kind = 'soon';
  const { tone, label: state } = kinds[kind];
  const dates = [
    localize(state),
    !revoked &&
      localize(expired ? 'com_ui_channel_links_expired_on' : 'com_ui_channel_links_expires', {
        0: date(link.expiresAtMs),
      }),
    link.lastUsedAtMs != null &&
      localize('com_ui_channel_links_last_used', { 0: date(link.lastUsedAtMs) }),
  ]
    .filter(Boolean)
    .join('\n');
  return (
    <li className="flex items-center gap-3">
      <InfoHoverCard
        label={localize('com_ui_channel_links_status', { 0: name })}
        text={dates}
        contentClassName="whitespace-pre-line"
        className="relative shrink-0"
        side={ESide.Top}
        align="start"
        collisionBoundary={boundary}
        collisionPadding={24}
        shape="circle"
        compact
      >
        <Initials name={link.actorHandle || label} />
        <span className="absolute end-0 bottom-0 flex" aria-hidden="true">
          <CompactStatusDot isInitializing={false} dialogTone={tone} />
        </span>
      </InfoHoverCard>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="text-text-primary text-sm font-medium [overflow-wrap:anywhere]">
          {label}
        </span>
        {scope && <p className="text-text-secondary text-xs [overflow-wrap:anywhere]">{scope}</p>}
        {kind !== 'active' && (
          <div className="flex">
            <Status kind={kind} reason={link.reason} />
          </div>
        )}
      </div>
      <div className="shrink-0">
        {link.state !== 'revoked' && (
          <Button
            ref={(node) => {
              askRef.current = node;
              register(node);
            }}
            variant="outline"
            size="sm"
            disabled={busy}
            aria-label={localize('com_ui_channel_links_disconnect_named', { 0: name })}
            onClick={onAsk}
          >
            {localize('com_ui_channel_unlink')}
          </Button>
        )}
      </div>
      <Confirm
        open={confirming && link.state !== 'revoked'}
        title={localize('com_ui_channel_links_confirm_named', { 0: name })}
        action={localize('com_ui_channel_unlink')}
        pending={busy}
        onOpenChange={(open) => {
          if (!open) onCancel();
        }}
        onConfirm={onConfirm}
      >
        <p>{localize('com_ui_channel_unlink_accounts', { 0: provider, count: 1 })}</p>
        {consequence && <p className="mt-2">{consequence}</p>}
      </Confirm>
    </li>
  );
}
