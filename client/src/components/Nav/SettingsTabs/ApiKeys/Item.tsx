import { useRef, useState } from 'react';
import { Plug, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button, TooltipAnchor } from '@librechat/client';
import type { TAgentApiKeyListItem } from 'librechat-data-provider';
import { formatDate, formatRelativeTime, getExpiryStatus, parseValidDate } from './utils';
import DeleteKeyDialog from './DeleteKeyDialog';
import { useLocalize } from '~/hooks';
import KeyGrant from './KeyGrant';

type ItemProps = {
  apiKey: TAgentApiKeyListItem;
  /** Key runs are limited to what the owner granted, so each key gets a way to grant. */
  grants?: boolean;
};

export default function Item({ apiKey, grants = false }: ItemProps) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const deleteButtonRef = useRef<HTMLButtonElement | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const grantButtonRef = useRef<HTMLButtonElement | null>(null);
  const [grantOpen, setGrantOpen] = useState(false);

  const status = getExpiryStatus(apiKey.expiresAt);
  const lastUsedDate = parseValidDate(apiKey.lastUsedAt);
  const formattedLastUsed = apiKey.lastUsedAt ? formatRelativeTime(apiKey.lastUsedAt, locale) : '';
  const hasLastUsed = apiKey.lastUsedAt != null && apiKey.lastUsedAt.trim() !== '';
  const expiresDate = parseValidDate(apiKey.expiresAt);
  const formattedExpiry = apiKey.expiresAt ? formatDate(apiKey.expiresAt, locale) : '';
  const hasExpiry = apiKey.expiresAt != null && apiKey.expiresAt.trim() !== '';

  return (
    <li className="group hover:bg-surface-secondary/50 flex flex-wrap items-start justify-between gap-x-3 gap-y-2 px-3 py-3 transition-colors first:rounded-t-xl last:rounded-b-xl sm:flex-nowrap sm:px-4">
      <div className="min-w-0 flex-1 basis-[min(100%,11rem)] space-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-text-primary min-w-0 font-medium wrap-anywhere">{apiKey.name}</span>
          {status?.state === 'expired' && (
            <span className="border-status-error-border bg-status-error-subtle text-status-error max-w-full rounded-full border px-2 py-0.5 text-xs font-medium">
              {localize('com_ui_api_key_expired')}
            </span>
          )}
          {status?.state === 'expiring' && (
            <span className="border-status-warning-border bg-status-warning-subtle text-status-warning max-w-full rounded-full border px-2 py-0.5 text-xs font-medium">
              {status.days === 1
                ? localize('com_ui_api_key_expires_in_day')
                : localize('com_ui_api_key_expires_in_days', { 0: status.days })}
            </span>
          )}
        </div>
        <div className="text-text-secondary flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
          <code dir="ltr" className="max-w-full font-mono wrap-anywhere">
            {apiKey.keyPrefix}…
          </code>
          {!hasLastUsed && <span>{localize('com_ui_api_key_never_used')}</span>}
          {hasLastUsed && formattedLastUsed !== '' && lastUsedDate != null && (
            <time dateTime={lastUsedDate.toISOString()}>
              {localize('com_ui_api_key_last_used', { 0: formattedLastUsed })}
            </time>
          )}
          {!hasExpiry && <span>{localize('com_ui_api_key_no_expiration')}</span>}
          {hasExpiry && formattedExpiry !== '' && expiresDate != null && (
            <time dateTime={expiresDate.toISOString()}>
              {localize(
                status?.state === 'expired'
                  ? 'com_ui_api_key_expired_on'
                  : 'com_ui_api_key_expires_on',
                { 0: formattedExpiry },
              )}
            </time>
          )}
        </div>
      </div>
      <div className="ms-auto flex shrink-0 items-center gap-2 self-center">
        {/* A key issued to an integration holds no grants, so there is nothing to open for it. */}
        {grants && apiKey.bound !== true && (
          <TooltipAnchor
            description={localize('com_ui_api_key_grant_title')}
            render={
              <Button
                ref={grantButtonRef}
                variant="outline"
                size="icon"
                onClick={() => setGrantOpen(true)}
                aria-label={localize('com_ui_api_key_grant_open', { 0: apiKey.name })}
                aria-haspopup="dialog"
                className="size-8 shrink-0"
              >
                <Plug className="icon-sm" aria-hidden="true" />
              </Button>
            }
          />
        )}
        <TooltipAnchor
          description={localize('com_ui_delete')}
          render={
            <Button
              ref={deleteButtonRef}
              variant="destructive-soft"
              size="icon"
              onClick={() => setDeleteOpen(true)}
              aria-label={localize('com_ui_api_key_delete_name', { 0: apiKey.name })}
              aria-haspopup="dialog"
              className="size-8 shrink-0"
            >
              <Trash2 className="icon-sm" aria-hidden="true" />
            </Button>
          }
        />
      </div>
      {grantOpen && (
        <KeyGrant
          id={apiKey.id}
          name={apiKey.name}
          onOpenChange={setGrantOpen}
          triggerRef={grantButtonRef}
        />
      )}
      <DeleteKeyDialog
        id={apiKey.id}
        name={apiKey.name}
        keyPrefix={apiKey.keyPrefix}
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        triggerRef={deleteButtonRef}
      />
    </li>
  );
}
