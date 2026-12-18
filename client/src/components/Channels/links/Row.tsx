import { useEffect, useId, useRef } from 'react';
import { Button } from '@librechat/client';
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
  /** What else goes with the link, said while asking for the confirmation. */
  consequence?: string;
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
  consequence,
  register,
  onAsk,
  onCancel,
  onConfirm,
}: RowProps) {
  const localize = useLocalize();
  const id = useId();
  const name = scope ? `${label}, ${scope}` : label;
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  const askRef = useRef<HTMLButtonElement | null>(null);
  const asked = useRef(false);
  const rowRef = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    // Focus returns to Disconnect when the confirmation closes, unless another row's
    // confirmation took it.
    const row = document.activeElement?.closest('li');
    const elsewhere = row != null && row !== rowRef.current;
    if (confirming) confirmRef.current?.focus();
    else if (asked.current && !elsewhere) askRef.current?.focus();
    asked.current = confirming;
  }, [confirming]);
  let when: string | undefined;
  if (link.state === 'expired')
    when = localize('com_ui_channel_links_expired_on', { 0: date(link.expiresAtMs) });
  else if (link.state !== 'revoked')
    when = localize('com_ui_channel_links_expires', { 0: date(link.expiresAtMs) });
  return (
    <li ref={rowRef} className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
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
        <Status kind={link.state} reason={link.reason} />
        {link.state !== 'revoked' && !confirming && (
          <Button
            ref={(node) => {
              askRef.current = node;
              register(node);
            }}
            variant="destructive-soft"
            size="sm"
            disabled={busy}
            aria-label={localize('com_ui_channel_links_disconnect_named', { 0: name })}
            onClick={onAsk}
          >
            {localize('com_ui_channel_link_revoke')}
          </Button>
        )}
      </div>
      {confirming && (
        <div
          role="group"
          aria-label={localize('com_ui_channel_links_confirm_named', { 0: name })}
          className="flex w-full flex-wrap items-center justify-end gap-2"
        >
          <span className="text-text-primary me-auto text-sm text-pretty" aria-hidden="true">
            {localize('com_ui_channel_links_confirm_named', { 0: name })}
          </span>
          {consequence && (
            <p id={id} className="text-text-secondary order-first w-full text-xs text-pretty">
              {consequence}
            </p>
          )}
          <Button variant="outline" size="sm" disabled={busy} onClick={onCancel}>
            {localize('com_ui_cancel')}
          </Button>
          <Button
            ref={confirmRef}
            variant="destructive"
            size="sm"
            disabled={busy}
            aria-label={localize('com_ui_channel_links_confirm_named', { 0: name })}
            aria-describedby={consequence ? id : undefined}
            onClick={onConfirm}
          >
            {localize('com_ui_channel_link_revoke')}
          </Button>
        </div>
      )}
    </li>
  );
}
