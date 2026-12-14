import { useMemo, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { PermissionBits } from 'librechat-data-provider';
import {
  Chip,
  Alert,
  Button,
  Spinner,
  OGDialog,
  DropdownPopup,
  OGDialogTemplate,
} from '@librechat/client';
import {
  Play,
  Trash,
  Pause,
  Ellipsis,
  ArrowLeft,
  ExternalLink,
  ChevronRight,
  AlertTriangle,
} from 'lucide-react';
import type {
  AdminConnections,
  ConnectionSetup,
  AdminConnection,
  EventSetupAccess,
  ConnectionProvider,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks';
import type { SetupProvider } from './pending';
import {
  useEventTokenMutations,
  useEventSetupMutations,
  useAllEventSubscriptions,
  useEventSetupConnections,
} from '~/data-provider/Events';
import { callbackUrl, isProvider, providerLabels, providers, leave } from './pending';
import { cn, rowActionClasses } from '~/utils';
import { ProviderCard, Way } from './Catalog';
import { setupErrorText } from './errors';
import { ProviderIcon } from './Provider';
import Tokens, { Hooks } from './Tokens';
import Share, { Owner } from './Share';
import { useLocalize } from '~/hooks';
import Remove from './Remove';

/** Each provider's name as the list of providers titles it. */
const titles: Record<ConnectionProvider, TranslationKeys> = {
  github: 'com_ui_events_provider_github',
  linear: 'com_ui_events_provider_linear',
  webhook: 'com_ui_events_provider_webhooks',
};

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
  webhooks,
  initialProvider,
  go = (url: string) => window.location.assign(url),
}: {
  access: EventSetupAccess;
  /**
   * Webhook sources, where the caller lists them among the providers: they are added and listed
   * by their own form, which opens as that provider's details. Absent, they are not listed here.
   */
  webhooks?: ReactNode;
  /** Optional provider to open directly when navigating from a provider-specific connect action. */
  initialProvider?: ConnectionProvider;
  /** Leaves for a provider's page. The same tab is used, so the callback returns to it. */
  go?: (url: string) => void;
}) {
  const localize = useLocalize();
  const lists = access.read || access.use === true;
  const list = useEventSetupConnections(lists);
  const subscribed = useAllEventSubscriptions(access.use === true);
  const { install, mark, remove } = useEventSetupMutations();
  const tokens = useEventTokenMutations();
  const [blocked, setBlocked] = useState(false);
  /** The provider whose details are open; none shows the list of providers. */
  const [open, setOpen] = useState<ConnectionProvider | null>(initialProvider ?? null);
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

  const setupOf = (provider: SetupProvider) => offered.find((setup) => setup.provider === provider);
  const rows = (provider: SetupProvider) => {
    const mine = found.filter((connection) => connection.provider === provider);
    if (mine.length === 0) {
      return (
        <p className="text-text-secondary text-sm">
          {localize(
            access.manage
              ? 'com_ui_events_connections_empty'
              : 'com_ui_events_connections_empty_read_only',
          )}
        </p>
      );
    }
    return (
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
              (connection.kind === 'github_token' ? tokens.remove : remove).mutate(connection.id, {
                onSuccess: done,
              })
            }
          />
        ))}
      </ul>
    );
  };
  /** The addresses an operator registers on the provider's app, kept off the page itself. */
  const details = (setup: Offer) => (
    <>
      <p>
        {localize(
          setup.provider === 'github'
            ? 'com_ui_events_connect_installed_hint'
            : 'com_ui_events_connect_linear_hint',
        )}
      </p>
      <p>
        {localize('com_ui_events_connect_urls_hint', {
          0: localize(providerLabels[setup.provider]),
        })}
      </p>
      <dl className="flex flex-col gap-1">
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
    </>
  );
  /** Installing the provider's app, for whoever manages events. */
  const appWay = (provider: SetupProvider) => {
    const setup = setupOf(provider);
    if (!access.manage || setup == null) {
      return null;
    }
    const busy = install.isLoading && install.variables === provider;
    const github = provider === 'github';
    return (
      <Way
        key={`app-${provider}`}
        title={localize(github ? 'com_ui_events_way_github_app' : 'com_ui_events_way_linear_app')}
        note={localize(
          github ? 'com_ui_events_way_github_app_note' : 'com_ui_events_way_linear_app_note',
        )}
        actions={
          <>
            {github && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-auto min-h-9 max-w-full text-center whitespace-normal"
                disabled={!setup.configured || install.isLoading}
                onClick={() => connect(provider, 'authorize')}
              >
                <span className="py-1.5">{localize('com_ui_events_connect_installed')}</span>
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              className="h-auto min-h-9 max-w-full text-center whitespace-normal"
              disabled={!setup.configured || install.isLoading}
              aria-busy={busy}
              aria-label={localize(connectLabels[provider])}
              onClick={() => connect(provider, 'url')}
            >
              <span className="inline-grid place-items-center py-1.5">
                <span
                  aria-hidden={busy || undefined}
                  className={cn('col-start-1 row-start-1', busy && 'opacity-0')}
                >
                  {localize(connectLabels[provider])}
                </span>
                {busy && <Spinner size={16} className="col-start-1 row-start-1 size-4" />}
              </span>
            </Button>
          </>
        }
        details={details(setup)}
      />
    );
  };
  /** A GitHub account of the caller's own: sign in where offered, a pasted token otherwise. */
  const signIn = list.data?.tokenSignIn;
  const accountWay =
    list.data?.tokens === true ? (
      <Way
        key="account-github"
        title={localize('com_ui_events_way_github_account')}
        note={localize('com_ui_events_way_github_account_note')}
        actions={
          <>
            <TokenDialog primary={signIn == null} />
            {signIn != null && (
              <Button
                type="button"
                size="sm"
                className="h-auto min-h-9 max-w-full text-center whitespace-normal"
                onClick={() => setBlocked(!leave(signIn, go))}
              >
                <span className="py-1.5">{localize('com_ui_events_way_github_sign_in')}</span>
              </Button>
            )}
          </>
        }
      />
    ) : null;
  const githubWays = [appWay('github'), accountWay].filter((way) => way != null);
  const linear = setupOf('linear') != null || found.some((one) => one.provider === 'linear');
  const all = list.data?.connections ?? [];
  /**
   * The providers listed: GitHub always once the list is read, so an operator sees what is
   * missing; Linear when set up or used. Webhook sources keep their own reads, so they stay listed
   * (and open on their own) when the connections list could not be read.
   */
  const listed: ConnectionProvider[] = [
    ...(list.data != null ? (['github'] as const) : []),
    ...(linear ? (['linear'] as const) : []),
    ...(webhooks != null ? (['webhook'] as const) : []),
  ];
  /**
   * Whether a provider can be connected at all: its app is set up, a GitHub account may be
   * connected by token, or something is connected through it already.
   */
  const readyOf = (provider: ConnectionProvider) =>
    provider === 'webhook' ||
    setupOf(provider)?.configured === true ||
    (provider === 'github' && list.data?.tokens === true) ||
    countOf(provider) > 0;
  /** Connecting straight from the row: an app install, for whoever manages events, while none is. */
  const ctaOf = (provider: ConnectionProvider) => {
    if (provider === 'webhook' || !access.manage) return undefined;
    const setup = setupOf(provider);
    if (setup == null || !setup.configured || countOf(provider) > 0) return undefined;
    return {
      label: localize(connectLabels[provider]),
      busy: install.isLoading && install.variables === provider,
      disabled: install.isLoading,
      onClick: () => connect(provider, 'url'),
    };
  };
  /** The provider whose details show: the one opened, or the only one there is to list. */
  const shown =
    (open != null && listed.includes(open) ? open : null) ??
    (listed.length === 1 ? listed[0] : null);
  const countOf = (provider: ConnectionProvider) =>
    all.filter((connection) => connection.provider === provider).length;
  const usedBy = (provider: ConnectionProvider): number | undefined => {
    if (subscribed.data == null) return undefined;
    const ids = new Set(
      all.filter((connection) => connection.provider === provider).map((one) => one.id),
    );
    return subscribed.data.subscriptions.filter((one) => ids.has(one.connection)).length;
  };

  return (
    <div className="flex flex-col gap-4">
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
      {failure != null && <Alert variant="error">{setupErrorText(localize, failure, title)}</Alert>}
      {blocked && <Alert variant="error">{localize('com_ui_events_error')}</Alert>}
      {listed.length > 0 && shown == null && (
        <ul
          aria-label={localize('com_ui_events_providers')}
          className="border-border-light bg-surface-secondary divide-border-light flex flex-col divide-y overflow-hidden rounded-2xl border"
        >
          {listed.map((provider) => (
            <ProviderRow
              key={provider}
              provider={provider}
              title={localize(titles[provider])}
              connected={countOf(provider)}
              usedBy={usedBy(provider)}
              ready={readyOf(provider)}
              onOpen={() => setOpen(provider)}
              cta={ctaOf(provider)}
            />
          ))}
        </ul>
      )}
      {shown != null && (
        <div className="flex flex-col gap-3">
          {listed.length > 1 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="self-start"
              onClick={() => setOpen(null)}
            >
              <ArrowLeft className="size-4" aria-hidden="true" />
              {localize('com_ui_events_all_providers')}
            </Button>
          )}
          {shown === 'github' && (
            <ProviderCard
              provider="github"
              title={localize('com_ui_events_provider_github')}
              description={localize('com_ui_events_provider_github_about')}
              ways={githubWays.length > 0 ? githubWays : undefined}
              installed={rows('github')}
            />
          )}
          {shown === 'linear' && (
            <ProviderCard
              provider="linear"
              title={localize('com_ui_events_provider_linear')}
              description={localize('com_ui_events_provider_linear_about')}
              ways={appWay('linear') ?? undefined}
              installed={rows('linear')}
            />
          )}
          {shown === 'webhook' && (
            <ProviderCard
              provider="webhook"
              title={localize('com_ui_events_provider_webhooks')}
              description={localize('com_ui_events_provider_webhook_about')}
            >
              {webhooks}
            </ProviderCard>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * One provider in the list, as a settings row: its mark and name, how many automations use it
 * and how many accounts are connected, its state, and a way into its details.
 */
function ProviderRow({
  provider,
  title,
  connected,
  usedBy,
  ready,
  onOpen,
  cta,
}: {
  provider: ConnectionProvider;
  title: string;
  connected: number;
  /** How many of the caller's subscriptions use it; absent where they are not read. */
  usedBy?: number;
  /** Whether the deployment has the provider set up, so it can be connected at all. */
  ready: boolean;
  onOpen: () => void;
  /** The one action that connects it from the row, where nothing is connected yet. */
  cta?: { label: string; busy: boolean; disabled: boolean; onClick: () => void };
}) {
  const localize = useLocalize();
  const missing = !ready || connected === 0;
  let state = localize('com_ui_events_provider_connected', { 0: connected });
  if (!ready) {
    state = localize('com_ui_events_provider_not_set_up');
  } else if (connected === 0) {
    state = localize('com_ui_events_provider_not_connected');
  }
  return (
    <li className="hover:bg-surface-hover flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 transition-colors motion-reduce:transition-none">
      <button
        type="button"
        data-testid={`event-provider-row-${provider}`}
        onClick={onOpen}
        className="focus-visible:ring-focus-subtle flex min-w-[min(100%,10rem)] flex-1 items-center gap-3 rounded-lg text-start focus-visible:ring-2 focus-visible:outline-hidden"
      >
        <span className="bg-surface-tertiary text-text-primary flex size-9 shrink-0 items-center justify-center rounded-xl">
          <ProviderIcon provider={provider} className="size-4" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-text-primary text-sm font-medium wrap-anywhere">{title}</span>
          <span className="text-text-secondary flex flex-wrap items-center gap-x-2 text-xs">
            <span className={cn('inline-flex items-center gap-1', missing && 'text-text-warning')}>
              {missing && <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />}
              {state}
            </span>
            {usedBy != null && (
              <span>
                {usedBy === 1
                  ? localize('com_ui_events_provider_used_by_single')
                  : localize('com_ui_events_provider_used_by', { 0: usedBy })}
              </span>
            )}
          </span>
        </span>
        <ChevronRight className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
      </button>
      {cta != null && (
        <Button
          type="button"
          size="sm"
          className="ms-auto h-auto min-h-9 max-w-full text-center whitespace-normal"
          disabled={cta.disabled}
          aria-busy={cta.busy}
          aria-label={cta.label}
          onClick={cta.onClick}
        >
          <ProviderIcon provider={provider} className="size-4 shrink-0" />
          <span className="inline-grid place-items-center py-1.5">
            <span
              aria-hidden={cta.busy || undefined}
              className={cn('col-start-1 row-start-1', cta.busy && 'opacity-0')}
            >
              {cta.label}
            </span>
            {cta.busy && <Spinner size={16} className="col-start-1 row-start-1 size-4" />}
          </span>
          <ExternalLink className="size-3.5 shrink-0" aria-hidden="true" />
        </Button>
      )}
    </li>
  );
}

/**
 * Adding a GitHub account connection by pasting a token, in a dialog: the primary way where
 * the deployment offers no sign-in with GitHub, and the other way where it does.
 */
function TokenDialog({ primary }: { primary: boolean }) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      <Button
        ref={triggerRef}
        type="button"
        size="sm"
        variant={primary ? 'default' : 'outline'}
        className="h-auto min-h-9 max-w-full text-center whitespace-normal"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <span className="py-1.5">
          {localize(
            primary ? 'com_ui_events_way_github_token' : 'com_ui_events_way_github_token_instead',
          )}
        </span>
      </Button>
      <OGDialog open={open} onOpenChange={setOpen} triggerRef={triggerRef}>
        <OGDialogTemplate
          title={localize('com_ui_events_token_title')}
          className="w-11/12 max-w-lg"
          main={<Tokens />}
        />
      </OGDialog>
    </>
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
      className="group hover:bg-surface-secondary flex flex-wrap items-center gap-2 rounded-lg px-2 py-1.5"
    >
      <span className="flex min-w-[min(100%,8rem)] flex-1 flex-col">
        <span className="text-text-primary text-sm font-medium wrap-anywhere">{name}</span>
        <Owner access={connection.access} />
        {token && <Hooks hooks={connection.hooks} />}
      </span>
      <div className="ms-auto flex max-w-full flex-wrap items-center gap-1.5">
        {connection.provider === 'github' && (
          <Chip tone="neutral">
            {localize(
              token ? 'com_ui_events_kind_github_account' : 'com_ui_events_kind_github_app',
            )}
          </Chip>
        )}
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
      </div>
    </li>
  );
}
