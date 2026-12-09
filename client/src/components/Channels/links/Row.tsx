import { useEffect, useRef } from 'react';
import { Button, Chip } from '@librechat/client';
import type { ChannelProviderLink } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';
import Status from './Status';

const date = (ms: number) => new Date(ms).toLocaleDateString(undefined, { dateStyle: 'medium' });

interface RowProps {
  link: ChannelProviderLink;
  label: string;
  scope?: string;
  confirming: boolean;
  busy: boolean;
  /** Registers the Disconnect button, so the dialog can move focus to it after a revocation. */
  register: (node: HTMLButtonElement | null) => void;
  onAsk: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}

/** One link. Disconnecting swaps the action for an inline confirmation instead of a dialog. */
export default function Row({
  link,
  label,
  scope,
  confirming,
  busy,
  register,
  onAsk,
  onCancel,
  onConfirm,
}: RowProps) {
  const localize = useLocalize();
  const name = scope ? `${label}, ${scope}` : label;
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  const askRef = useRef<HTMLButtonElement | null>(null);
  const asked = useRef(false);
  const rowRef = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    // Focus returns to Disconnect only when the confirmation closed with focus still in this row
    // (or dropped to the page), not when another row's confirmation took it.
    const active = document.activeElement;
    const here = !active || active === document.body || rowRef.current?.contains(active);
    if (confirming) confirmRef.current?.focus();
    else if (asked.current && here) askRef.current?.focus();
    asked.current = confirming;
  }, [confirming]);
  let when: string | undefined;
  if (link.state === 'expired')
    when = localize('com_ui_channel_links_expired_on', { 0: date(link.expiresAtMs) });
  else if (link.state !== 'revoked')
    when = localize('com_ui_channel_links_expires', { 0: date(link.expiresAtMs) });
  return (
    <li
      ref={rowRef}
      className="border-border-light flex flex-col gap-2 border-b py-3 last:border-b-0 sm:flex-row sm:items-center"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-text-primary truncate text-sm font-medium">{label}</span>
          {scope && (
            <Chip tone="surface" className="max-w-full">
              {scope}
            </Chip>
          )}
        </div>
        {(when || link.lastUsedAtMs != null) && (
          <p className="text-text-secondary text-xs">
            {when}
            {link.lastUsedAtMs != null && (
              <>
                <span aria-hidden="true"> · </span>
                {localize('com_ui_channel_links_last_used', { 0: date(link.lastUsedAtMs) })}
              </>
            )}
          </p>
        )}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <Status kind={link.state} reason={link.reason} />
        {link.state !== 'revoked' && !confirming && (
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
            {localize('com_ui_channel_link_revoke')}
          </Button>
        )}
        {confirming && (
          <div
            role="group"
            aria-label={localize('com_ui_channel_links_confirm_ask')}
            className="flex items-center gap-2"
          >
            <span className="text-text-primary text-sm" aria-hidden="true">
              {localize('com_ui_channel_links_confirm_ask')}
            </span>
            <Button
              ref={confirmRef}
              variant="destructive"
              size="sm"
              disabled={busy}
              aria-label={localize('com_ui_channel_links_confirm_named', { 0: name })}
              onClick={onConfirm}
            >
              {localize('com_ui_confirm')}
            </Button>
            <Button variant="outline" size="sm" disabled={busy} onClick={onCancel}>
              {localize('com_ui_cancel')}
            </Button>
          </div>
        )}
      </div>
    </li>
  );
}
