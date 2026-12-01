import { useMemo, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { Ellipsis, Pause, Play, Trash } from 'lucide-react';
import { Alert, Button, Chip, DropdownPopup, Spinner } from '@librechat/client';
import type { AdminConnection, EventSetupAccess } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import type { SetupProvider } from './pending';
import { useEventSetupConnections, useEventSetupMutations } from '~/data-provider/Events';
import { callbackUrl, providers, leave } from './pending';
import { setupErrorLabel } from './errors';
import { rowActionClasses } from '~/utils';
import { useLocalize } from '~/hooks';
import Remove from './Remove';

const providerLabels: Record<SetupProvider, TranslationKeys> = {
  github: 'com_ui_events_provider_github',
};

const connectLabels: Record<SetupProvider, TranslationKeys> = {
  github: 'com_ui_events_connect_github',
};

/**
 * The provider installs connected to this tenant, for whoever holds the events grants: the
 * list with `read:events`, and connecting, suspending, resuming and removing with
 * `manage:events`. What it hides the server refuses as well.
 */
export default function Connections({
  access,
  go = (url: string) => window.location.assign(url),
}: {
  access: EventSetupAccess;
  /** Leaves for a provider's page. The same tab is used, so the callback returns to it. */
  go?: (url: string) => void;
}) {
  const localize = useLocalize();
  const list = useEventSetupConnections(access.read);
  const { install, mark, remove } = useEventSetupMutations();
  const [blocked, setBlocked] = useState(false);
  // Webhook sources are connections too; they are listed and made in their own section.
  const found = (list.data?.connections ?? []).filter((connection) =>
    (providers as readonly string[]).includes(connection.provider),
  );
  const failure: unknown = install.error ?? mark.error ?? remove.error;

  const connect = (link: 'url' | 'authorize') => {
    setBlocked(false);
    install.mutate(undefined, {
      onSuccess: (links) => setBlocked(!leave(links[link], go)),
    });
  };

  if (!access.read) {
    return (
      <p className="text-text-secondary text-sm">{localize('com_ui_events_connect_no_grant')}</p>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {list.isLoading && (
        <p role="status" className="text-text-secondary text-sm">
          {localize('com_ui_events_connections_loading')}
        </p>
      )}
      {list.isError && (
        <div className="flex flex-col items-start gap-2">
          <Alert variant="error">{localize('com_ui_events_connections_error')}</Alert>
          <Button
            type="button"
            variant="outline"
            disabled={list.isFetching}
            onClick={() => void list.refetch()}
          >
            {localize('com_ui_retry')}
          </Button>
        </div>
      )}
      {list.data != null && !list.data.configured && (
        <Alert variant="warning">{localize('com_ui_events_connections_unconfigured')}</Alert>
      )}
      {list.data != null && found.length === 0 && (
        <p className="text-text-secondary text-sm">
          {localize(
            access.manage
              ? 'com_ui_events_connections_empty'
              : 'com_ui_events_connections_empty_read_only',
          )}
        </p>
      )}
      {providers.map((provider) => {
        const mine = found.filter((connection) => connection.provider === provider);
        if (mine.length === 0) {
          return null;
        }
        return (
          <section key={provider} aria-label={localize(providerLabels[provider])}>
            <h3 className="text-text-secondary text-2xs mb-1 font-medium tracking-wide uppercase">
              {localize(providerLabels[provider])}
            </h3>
            <ul className="flex flex-col gap-0.5">
              {mine.map((connection) => (
                <Row
                  key={connection.id}
                  connection={connection}
                  canManage={access.manage}
                  busy={mark.isLoading || remove.isLoading}
                  onMark={(status) => mark.mutate({ id: connection.id, status })}
                  onRemove={(done) => remove.mutate(connection.id, { onSuccess: done })}
                />
              ))}
            </ul>
          </section>
        );
      })}
      {failure != null && <Alert variant="error">{localize(setupErrorLabel(failure))}</Alert>}
      {blocked && <Alert variant="error">{localize('com_ui_events_error')}</Alert>}
      {access.manage && list.data != null && (
        <div className="flex flex-col gap-2">
          {providers.map((provider) => (
            <div key={provider} className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                disabled={!list.data.configured || install.isLoading}
                onClick={() => connect('url')}
              >
                {install.isLoading ? (
                  <Spinner className="size-4" />
                ) : (
                  localize(connectLabels[provider])
                )}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={!list.data.configured || install.isLoading}
                onClick={() => connect('authorize')}
              >
                {localize('com_ui_events_connect_installed')}
              </Button>
            </div>
          ))}
          <p className="text-text-secondary text-xs">
            {localize('com_ui_events_connect_installed_hint')}
          </p>
          <p className="text-text-secondary text-xs">
            {localize('com_ui_events_connect_urls_hint')}
          </p>
          <dl className="text-text-secondary flex flex-col gap-1 text-xs">
            <div>
              <dt className="font-medium">{localize('com_ui_events_connect_webhook')}</dt>
              <dd className="text-text-primary break-all">
                <code>{list.data.ingress}</code>
              </dd>
            </div>
            <div>
              <dt className="font-medium">{localize('com_ui_events_connect_callback')}</dt>
              <dd className="text-text-primary break-all">
                <code>{callbackUrl('github')}</code>
              </dd>
            </div>
          </dl>
        </div>
      )}
    </div>
  );
}

/** One connection: the account, whether its events arrive, and what a manager can do with it. */
function Row({
  connection,
  canManage,
  busy,
  onMark,
  onRemove,
}: {
  connection: AdminConnection;
  canManage: boolean;
  busy: boolean;
  onMark: (status: AdminConnection['status']) => void;
  onRemove: (done: () => void) => void;
}) {
  const localize = useLocalize();
  const [menuOpen, setMenuOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const removeRef = useRef<HTMLButtonElement | null>(null);
  const active = connection.status === 'active';
  const name = connection.account.name;

  const items = useMemo(
    () => [
      {
        label: localize(
          active ? 'com_ui_events_connection_suspend' : 'com_ui_events_connection_resume',
        ),
        onClick: () => onMark(active ? 'suspended' : 'active'),
        icon: active ? (
          <Pause className="icon-sm text-text-primary me-2" aria-hidden="true" />
        ) : (
          <Play className="icon-sm text-text-primary me-2" aria-hidden="true" />
        ),
        disabled: busy,
      },
      {
        label: localize('com_ui_remove'),
        onClick: () => setRemoving(true),
        icon: <Trash className="icon-sm text-text-primary me-2" aria-hidden="true" />,
        ariaHasPopup: 'dialog' as const,
        hideOnClick: false,
        ref: removeRef,
        render: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
      },
    ],
    // `onMark` is made anew each render; the row's own state decides when the menu changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [localize, active, busy],
  );

  return (
    <li
      data-testid="event-connection"
      className="group hover:bg-surface-secondary flex items-center gap-2 rounded-lg px-2 py-1.5"
    >
      <span className="text-text-primary min-w-0 flex-1 truncate text-sm font-medium" title={name}>
        {name}
      </span>
      <Chip tone={active ? 'success' : 'warning'}>
        {localize(
          active ? 'com_ui_events_connection_active' : 'com_ui_events_connection_suspended',
        )}
      </Chip>
      {canManage && (
        <>
          <DropdownPopup
            portal={true}
            menuId={`event-connection-menu-${connection.id}`}
            focusLoop={true}
            className="z-[125]"
            unmountOnHide={true}
            isOpen={menuOpen}
            setIsOpen={setMenuOpen}
            trigger={
              <Ariakit.MenuButton
                aria-label={`${localize('com_ui_events_connection_options')}: ${name}`}
                className={rowActionClasses({ open: menuOpen })}
              >
                <Ellipsis className="size-4" aria-hidden={true} />
              </Ariakit.MenuButton>
            }
            items={items}
          />
          <Remove
            open={removing}
            id={connection.id}
            name={name}
            onOpenChange={setRemoving}
            onConfirm={() => onRemove(() => setRemoving(false))}
            triggerRef={removeRef}
          />
        </>
      )}
    </li>
  );
}
