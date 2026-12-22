import { useRef, useEffect } from 'react';
import { Button } from '@librechat/client';
import type { ChannelProviderLink } from 'librechat-data-provider';
import Confirm from '~/components/Nav/SettingsTabs/Integrations/Confirm';
import Initials from '~/components/Nav/Settings/Initials';
import { useLocalize } from '~/hooks';
import Status from './Status';

const date = (ms: number) => new Date(ms).toLocaleDateString(undefined, { dateStyle: 'medium' });

interface RowProps {
  link: ChannelProviderLink;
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
  let when: string | undefined;
  if (link.state === 'expired')
    when = localize('com_ui_channel_links_expired_on', { 0: date(link.expiresAtMs) });
  else if (link.state !== 'revoked')
    when = localize('com_ui_channel_links_expires', { 0: date(link.expiresAtMs) });
  return (
    <li className="flex flex-wrap items-center gap-2">
      <Initials name={link.actorHandle || label} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="text-text-primary text-sm font-medium [overflow-wrap:anywhere]">
          {label}
        </span>
        {scope && <p className="text-text-secondary text-xs [overflow-wrap:anywhere]">{scope}</p>}
        {(when || link.lastUsedAtMs != null) && (
          <p className="text-text-secondary text-xs">
            {when}
            {link.lastUsedAtMs != null && (
              <>
                {when && <span aria-hidden="true"> · </span>}
                {localize('com_ui_channel_links_last_used', { 0: date(link.lastUsedAtMs) })}
              </>
            )}
          </p>
        )}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {link.state !== 'active' && <Status kind={link.state} reason={link.reason} />}
        {link.state !== 'revoked' && (
          <Button
            ref={(node) => {
              askRef.current = node;
              register(node);
            }}
            variant="outline"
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
        <p>{localize('com_ui_channel_unlink_description', { 0: provider })}</p>
        {consequence && <p className="mt-2">{consequence}</p>}
      </Confirm>
    </li>
  );
}
