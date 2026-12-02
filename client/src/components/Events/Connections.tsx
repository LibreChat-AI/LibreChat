import { useMemo, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { PermissionBits } from 'librechat-data-provider';
import { Ellipsis, Pause, Play, Trash } from 'lucide-react';
import { Alert, Button, Chip, DropdownPopup, Spinner } from '@librechat/client';
import type {
  AdminConnections,
  ConnectionSetup,
  AdminConnection,
  EventSetupAccess,
} from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import type { SetupProvider } from './pending';
import {
  useEventSetupConnections,
  useEventSetupMutations,
  useEventTokenMutations,
} from '~/data-provider/Events';
import { callbackUrl, isProvider, providerLabels, providers, leave } from './pending';
import { rowActionClasses } from '~/utils';
import { setupErrorText } from './errors';
import Tokens, { Hooks } from './Tokens';
import Share, { Owner } from './Share';
import { useLocalize } from '~/hooks';
import Remove from './Remove';

const connectLabels: Record<SetupProvider, TranslationKeys> = {
  github: 'com_ui_events_connect_github',
  linear: 'com_ui_events_connect_linear',
};

/** What each provider's install starts from and returns to, as this app knows the provider. */
type Offer = ConnectionSetup & { provider: SetupProvider };

/**
 * The providers to offer a connection to: those set up on the deployment, or, while none is,
 * GitHub alone so the operator sees what is missing. A server that predates the list describes
 * GitHub alone.
 */
function offers(data: AdminConnections): Offer[] {
  const listed: ConnectionSetup[] = data.providers ?? [
    { provider: 'github', configured: data.configured, ingress: data.ingress },
  ];
  const known = listed.filter((setup): setup is Offer => isProvider(setup.provider));
  const ready = known.filter((setup) => setup.configured);
  if (ready.length > 0) {
    return ready;
  }
  return known.filter((setup) => setup.provider === 'github');
}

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
  const lists = access.read || access.use === true;
  const list = useEventSetupConnections(lists);
  const { install, mark, remove } = useEventSetupMutations();
  const tokens = useEventTokenMutations();
  const [blocked, setBlocked] = useState(false);
  // Webhook sources are connections too; they are listed and made in their own section.
  const found = (list.data?.connections ?? []).filter((connection) =>
    (providers as readonly string[]).includes(connection.provider),
  );
  const failure: unknown = install.error ?? mark.error ?? remove.error ?? tokens.remove.error;
  const offered = list.data == null ? [] : offers(list.data);
  const configured = offered.some((setup) => setup.configured);
  /** The provider the last install asked; a refusal is worded with its name. */
  const asked = install.variables ?? 'github';
  const title = localize(providerLabels[isProvider(asked) ? asked : 'github']);

  const connect = (provider: SetupProvider, link: 'url' | 'authorize') => {
    setBlocked(false);
    install.mutate(provider, {
      onSuccess: (links) => setBlocked(!leave(links[link], go)),
    });
  };

  if (!lists) {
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
      {list.data != null && !configured && (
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
                  provider={localize(providerLabels[provider])}
                  canManage={access.manage}
                  busy={mark.isLoading || remove.isLoading || tokens.remove.isLoading}
                  onMark={(status) => mark.mutate({ id: connection.id, status })}
                  onRemove={(done) =>
                    // A token connection goes with its webhooks, which only its own route clears.
                    (connection.kind === 'github_token' ? tokens.remove : remove).mutate(
                      connection.id,
                      { onSuccess: done },
                    )
                  }
                />
              ))}
            </ul>
          </section>
        );
      })}
      {list.data?.tokens === true && <Tokens />}
      {failure != null && <Alert variant="error">{setupErrorText(localize, failure, title)}</Alert>}
      {blocked && <Alert variant="error">{localize('com_ui_events_error')}</Alert>}
      {access.manage &&
        offered.map((setup) => {
          const name = localize(providerLabels[setup.provider]);
          const busy = install.isLoading && install.variables === setup.provider;
          const github = setup.provider === 'github';
          return (
            <section
              key={setup.provider}
              aria-label={localize('com_ui_events_connect_provider', { 0: name })}
              className="flex flex-col gap-2"
            >
              {offered.length > 1 && (
                <h3 className="text-text-secondary text-2xs font-medium tracking-wide uppercase">
                  {localize('com_ui_events_connect_provider', { 0: name })}
                </h3>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  disabled={!setup.configured || install.isLoading}
                  onClick={() => connect(setup.provider, 'url')}
                >
                  {busy ? <Spinner className="size-4" /> : localize(connectLabels[setup.provider])}
                </Button>
                {github && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={!setup.configured || install.isLoading}
                    onClick={() => connect(setup.provider, 'authorize')}
                  >
                    {localize('com_ui_events_connect_installed')}
                  </Button>
                )}
              </div>
              <p className="text-text-secondary text-xs">
                {localize(
                  github
                    ? 'com_ui_events_connect_installed_hint'
                    : 'com_ui_events_connect_linear_hint',
                )}
              </p>
              <p className="text-text-secondary text-xs">
                {localize('com_ui_events_connect_urls_hint', { 0: name })}
              </p>
              <dl className="text-text-secondary flex flex-col gap-1 text-xs">
                <div>
                  <dt className="font-medium">{localize('com_ui_events_connect_webhook')}</dt>
                  <dd className="text-text-primary break-all">
                    <code>{setup.ingress}</code>
                  </dd>
                </div>
                <div>
                  <dt className="font-medium">{localize('com_ui_events_connect_callback')}</dt>
                  <dd className="text-text-primary break-all">
                    <code>{setup.callback ?? callbackUrl(setup.provider)}</code>
                  </dd>
                </div>
              </dl>
            </section>
          );
        })}
    </div>
  );
}

/** One connection: the account, whether its events arrive, and what a manager can do with it. */
function Row({
  connection,
  provider,
  canManage,
  busy,
  onMark,
  onRemove,
}: {
  connection: AdminConnection;
  /** The provider's name, as the removal note words it. */
  provider: string;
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
  const held = connection.operatorSuspended ?? !active;
  const token = connection.kind === 'github_token';
  const name = connection.name ?? connection.account.name;
  // A token connection's owner may remove it; suspending stays with whoever manages events.
  const canRemove =
    canManage || (token && ((connection.access?.permissions ?? 0) & PermissionBits.DELETE) !== 0);

  const items = useMemo(
    () => [
      ...(canManage
        ? [
            {
              label: localize(
                held ? 'com_ui_events_connection_resume' : 'com_ui_events_connection_suspend',
              ),
              onClick: () => onMark(held ? 'active' : 'suspended'),
              icon: !held ? (
                <Pause className="icon-sm text-text-primary me-2" aria-hidden="true" />
              ) : (
                <Play className="icon-sm text-text-primary me-2" aria-hidden="true" />
              ),
              disabled: busy,
            },
          ]
        : []),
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
    [localize, held, busy, canManage],
  );

  return (
    <li
      data-testid="event-connection"
      className="group hover:bg-surface-secondary flex items-center gap-2 rounded-lg px-2 py-1.5"
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-text-primary truncate text-sm font-medium" title={name}>
          {name}
        </span>
        <Owner access={connection.access} />
        {token && <Hooks hooks={connection.hooks} />}
      </span>
      {token && <Chip tone="neutral">{localize('com_ui_events_connection_token')}</Chip>}
      <Chip tone={active ? 'success' : 'warning'}>
        {localize(
          active ? 'com_ui_events_connection_active' : 'com_ui_events_connection_suspended',
        )}
      </Chip>
      <Share access={connection.access} name={name} canManage={canManage} />
      {canRemove && (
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
            provider={provider}
            onOpenChange={setRemoving}
            onConfirm={() => onRemove(() => setRemoving(false))}
            triggerRef={removeRef}
          />
        </>
      )}
    </li>
  );
}
