import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { ChevronLeft, ExternalLink, Plus, X } from 'lucide-react';
import {
  Alert,
  ErrorCard,
  Button,
  InfoHoverCard,
  Spinner,
  OGDialog,
  OGDialogTitle,
  OGDialogClose,
  OGDialogHeader,
  OGDialogContent,
} from '@librechat/client';
import type {
  AdminConnection,
  EventSetupAccess,
  PullRequestProvider,
} from 'librechat-data-provider';
import type { ComponentProps, RefObject } from 'react';
import type { TranslationKeys } from '~/hooks';
import {
  useIntegrationSignIn,
  signInErrorText,
  AccountActions,
  AccountRow,
  accountName,
  Pulls,
  signInUse,
} from './Accounts';
import {
  useClearIntegrationNoticeMutation,
  useIntegrationsQuery,
} from '~/data-provider/Integrations';
import ConnectedAccounts, { PROVIDERS } from '~/components/Nav/Settings/ConnectedAccounts';
import { useEventSetupMutations, useEventSetupConnections } from '~/data-provider/Events';
import { leaveGuardAtom, leaveForProvider } from '~/components/Workspace/Page/guard';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { Part, recovery } from '~/components/Nav/Settings/Place';
import { usePullRequestConnectionQuery } from '~/data-provider';
import { settingsOpenAtom } from '~/components/Nav/Settings';
import { ProviderIcon } from '~/components/Events/Provider';
import { setupErrorText } from '~/components/Events/errors';
import AddButton from '~/components/Channels/AddButton';
import useNotify from '~/components/Channels/useNotify';
import { leave } from '~/components/Events/pending';
import { Body } from '~/components/Channels/Frame';
import { Disconnect, Item, Faults } from './Item';
import { useLocalize } from '~/hooks';
import { setups } from './setups';
import Connect from './Connect';
import Follow from './Follow';

type Provider = PullRequestProvider | 'linear';
const grant = Symbol('grant');

/** What each provider calls its parts: what the caller's account is for, and who sends events. */
const WORDS: Record<Provider, { account?: boolean; shared?: TranslationKeys }> = {
  github: { account: true, shared: 'com_ui_integrations_organizations' },
  gitlab: { account: true },
  bitbucket: { account: true },
  linear: { shared: 'com_ui_integrations_workspaces' },
};

/**
 * One provider's window. It has a place for the caller's own account, which LibreChat asks the
 * provider with, and one for the organizations whose events the provider sends here. A part the
 * deployment does not have is not shown; one that is missing is an empty place with its button.
 */
export default function Detail({
  open,
  provider,
  access,
  pull,
  follows = false,
  onOpenChange,
  triggerRef,
}: {
  open: boolean;
  provider: Provider;
  /** Absent when the caller may not read event connections. */
  access?: EventSetupAccess;
  /** Whether the pull request sign-in is for this provider. */
  pull: boolean;
  /** Whether agents here can make a chat follow a pull request for the caller. */
  follows?: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
}) {
  const localize = useLocalize();
  const id = useId();
  const leaveGuard = useAtomValue(leaveGuardAtom);
  const setSettingsOpen = useSetAtom(settingsOpenAtom);
  const list = useEventSetupConnections(access != null);
  const status = usePullRequestConnectionQuery();
  const { install, mark, remove } = useEventSetupMutations();
  const [adding, setAdding] = useState(false);
  const [selected, setSelected] = useState<string | typeof grant>();
  const notify = useNotify();
  const [blocked, setBlocked] = useState(false);

  const returning = useRef<typeof selected>();
  const connectRef = useRef<HTMLButtonElement | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const github = provider === 'github';
  const words = WORDS[provider];
  const setup = provider === 'github' || provider === 'linear' ? provider : null;
  const connections = (list.data?.connections ?? []).filter((one) => one.provider === setup);
  const app = setups(list.data).find((one) => one.provider === setup)?.configured === true;
  const canManage = access?.manage === true;
  const installable = canManage && app;
  const addable = github && access != null && list.data?.tokens === true;
  /** Signing in to GitHub, where the deployment offers it: for pull requests, and for events
   *  where the caller may add token connections. */
  const integrations = useIntegrationsQuery(github);
  const scope = `${provider}:${open}`;
  const integrationsFailure = useQueryFailure(integrations, scope);
  const listFailure = useQueryFailure(list, scope);
  const githubProvider = integrations.data?.providers.find((one) => one.provider === 'github');
  const features =
    githubProvider?.features.filter((one) => one === 'pulls' || (one === 'events' && addable)) ??
    [];

  const optionalPrivate = github && githubProvider?.client === 'oauth_app' && features.length > 0;
  const signIn = useIntegrationSignIn(() => setAdding(false));
  const clearNotice = useClearIntegrationNoticeMutation();
  const signsIn = github && features.length > 0;
  const accounts = github
    ? (integrations.data?.accounts ?? []).filter((one) => one.provider === 'github')
    : [];
  const pending = accounts.some((one) => one.disconnecting);
  const pullsHere = features.includes('pulls');
  const { lookups, used } = signInUse(
    features,
    accounts,
    pull && status.data?.configured !== false,
  );
  /** Only the older sign-in still works, listed on its own, so no stored account is in use. */
  const stray = lookups && integrations.data != null && githubProvider == null;
  const backing = new Map(
    connections.flatMap((one) =>
      one.kind === 'github_token' && one.integration != null
        ? [[one.integration, one] as const]
        : [],
    ),
  );
  /** A token connection an account backs is listed as that account, not once more here. */
  const shared = connections.filter(
    (one) =>
      one.integration == null ||
      (integrations.data != null && !accounts.some((acct) => acct.id === one.integration)),
  );
  /** Where users sign in to GitHub, a pull request sign-in is listed as the account the server
   *  linked it to; until then only a connected one is listed, so it can still be disconnected. */
  const legacy =
    pull &&
    (!github || integrations.data != null) &&
    !(pullsHere && accounts.some((one) => one.linked));
  const legacyShown = legacy && (!pullsHere || status.data?.connected === true);
  const tokenOnly = addable && !canManage && !app && !legacy && !signsIn;
  const vacant = (signsIn || tokenOnly) && accounts.length === 0 && !legacyShown;

  const title =
    provider === 'linear'
      ? localize('com_ui_events_provider_linear')
      : localize(PROVIDERS[provider].name);
  const Icon = provider === 'linear' ? null : PROVIDERS[provider].Icon;
  const failure = install.error ?? (selected == null ? mark.error : null);

  const go = (url: string) => {
    if (leaveGuard != null) {
      onOpenChange(false);
      setSettingsOpen(false);
    }
    leaveForProvider(url, leaveGuard);
  };

  /** Installs the app, or (`authorize`) binds an installation that already exists. */
  const start = (link: 'url' | 'authorize') => {
    if (setup == null) return;
    mark.reset();
    setBlocked(false);
    install.mutate(setup, { onSuccess: (links) => setBlocked(!leave(links[link], go)) });
  };

  const update = (
    connection: AdminConnection,
    status: AdminConnection['status'],
    done?: () => void,
  ) => {
    install.reset();
    setBlocked(false);
    mark.mutate(
      { id: connection.id, status },
      {
        onSuccess: () => {
          done?.();
          notify.success('com_ui_github_updated');
        },
      },
    );
  };

  const item = (
    connection: AdminConnection,
    extra: Pick<ComponentProps<typeof Item>, 'onManage' | 'action'>,
  ) => (
    <Item
      key={connection.id}
      id={`${id}-${connection.id}`}
      connection={connection}
      provider={title}
      canManage={canManage}
      busy={mark.isLoading || remove.isLoading}
      onMark={(next, done) => update(connection, next, done)}
      onRemove={(done) =>
        remove.mutate(connection.id, {
          onSuccess: () => {
            done();
            setSelected(undefined);
            notify.success('com_ui_github_removed');
          },
        })
      }
      removeError={
        remove.isError && remove.variables === connection.id
          ? setupErrorText(localize, remove.error, title)
          : undefined
      }
      onRemoveReset={() => remove.reset()}
      markError={
        mark.isError && mark.variables?.id === connection.id
          ? setupErrorText(localize, mark.error, title)
          : undefined
      }
      {...extra}
    />
  );

  /** What the last line needs to know. Without all of it nothing is claimed. */
  const chosen = pullsHere
    ? accounts.find((one) => one.defaults.pulls && one.reason !== 'host_changed')
    : undefined;
  const lapsed = new Set(
    accounts
      .filter((one) => one.status === 'expired' || one.status === 'reconnect')
      .map((one) => one.id),
  );
  /** A connection an account backs sends nothing once the server stops offering events through
   *  sign-ins, and one whose account is being disconnected is on its way out, not paused. */
  const backs = githubProvider?.features.includes('events') === true;
  const sends = connections.filter(
    (one) =>
      one.integration == null ||
      (backs && !accounts.some((acct) => acct.disconnecting && acct.id === one.integration)),
  );
  const followed =
    follows &&
    !chosen?.disconnecting &&
    lookups &&
    list.data != null &&
    listFailure == null &&
    integrationsFailure == null &&
    integrations.data != null &&
    (!pull || (status.data != null && !status.isError));
  let account: ComponentProps<typeof Follow>['state']['account'] = 'none';
  if (chosen != null) {
    account = chosen.status === 'active' ? 'active' : 'ended';
  } else if (pull && status.data?.connected === true && status.data.configured) {
    account = 'active';
  } else if (pull && status.data?.expired === true) {
    account = 'ended';
  }

  const tokens = shared.filter((one) => one.kind === 'github_token');
  const organizations = shared.filter((one) => one.kind !== 'github_token');
  const person = accounts.find((one) => one.id === selected && !one.disconnecting);
  const target = person ? backing.get(person.id) : shared.find((one) => one.id === selected);
  const managing = selected === grant && legacy && status.data?.connected === true;
  const selectedName = person ? accountName(person) : (target?.name ?? target?.account.name);
  const name = managing
    ? (status.data?.account?.login ?? status.data?.account?.name ?? title)
    : selectedName;
  const empty =
    vacant && !shared.length && !installable && (list.data != null || listFailure == null);
  const unread = github && integrations.data == null && !shared.length;
  const connecting = github && !unread && (signsIn || addable) && (adding || empty);
  const back = () => {
    returning.current = selected;
    setAdding(false);
    setSelected(undefined);
  };
  const focus = useCallback(() => {
    const title = titleRef.current;
    const input =
      connecting && !signsIn
        ? title?.closest('[role="dialog"]')?.querySelector<HTMLInputElement>('input')
        : null;
    (input ?? title)?.focus();
  }, [connecting, signsIn]);
  const resetInstall = install.reset;
  const resetMark = mark.reset;
  useEffect(() => {
    if (!open) {
      resetInstall();
      resetMark();
      setBlocked(false);
      setAdding(false);
      setSelected(undefined);
    } else if (selected === grant && !managing) {
      connectRef.current?.focus();
      setSelected(undefined);
    } else if (returning.current != null) {
      const row = returning.current;
      returning.current = undefined;
      (row === grant
        ? connectRef.current
        : document.getElementById(`${id}-${row}-manage`)
      )?.focus();
    } else if (document.activeElement !== connectRef.current) focus();
  }, [id, open, selected, managing, unread, focus, resetInstall, resetMark]);
  const leaveManage = () => setSelected(undefined);
  const accountAction = person && (
    <AccountActions account={person} connection={target?.id} onDone={leaveManage} />
  );
  const TitleIcon = Icon ?? (() => <ProviderIcon provider="linear" className="size-5" />);
  const heading = connecting ? localize('com_ui_events_connect_github') : (name ?? title);
  const rows = (items: AdminConnection[]) =>
    items.map((one) => item(one, { onManage: () => setSelected(one.id) }));
  const targetAccount = accounts.find((one) => one.id === signIn.target);
  const clearSignIn = signIn.clear;
  const staleTarget =
    integrations.data != null &&
    signIn.target != null &&
    signIn.error != null &&
    !accounts.some((one) => one.id === signIn.target && !one.disconnecting);
  useEffect(() => {
    if (staleTarget) clearSignIn();
  }, [staleTarget, clearSignIn]);
  const inlineSignInError =
    !connecting &&
    !name &&
    signIn.target != null &&
    accounts.some(
      (one) =>
        one.id === signIn.target &&
        !one.disconnecting &&
        !one.disconnectFailed &&
        one.status !== 'active',
    );
  const hasOtherBody = Boolean(
    failure != null ||
      blocked ||
      signIn.error ||
      (access && listFailure != null) ||
      connecting ||
      target ||
      person ||
      managing ||
      followed ||
      (words.account && (legacy || accounts.length || signsIn || tokens.length)) ||
      (github && addable) ||
      (access && words.shared && (organizations.length || installable || (app && !signsIn))),
  );
  const add = !signsIn ? (
    <Button className="self-end" variant="outline" onClick={() => setAdding(true)}>
      {localize('com_ui_events_way_github_token')}
    </Button>
  ) : (
    <AddButton disabled={signIn.busy} onClick={() => setAdding(true)}>
      <Plus className="size-4" aria-hidden />
      {localize('com_ui_github_add_account')}
    </AddButton>
  );
  const AddIcon = install.isLoading ? Spinner : Plus;
  const actions = installable && (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {github && (
        <Button
          variant="inline-link"
          className="me-auto"
          disabled={install.isLoading}
          onClick={() => start('authorize')}
        >
          {localize('com_ui_integrations_link_install')}
          <ExternalLink className="size-4" aria-hidden />
        </Button>
      )}
      <AddButton disabled={install.isLoading} onClick={() => start('url')}>
        <AddIcon className="size-4" aria-hidden />
        {localize(github ? 'com_ui_github_add_org' : 'com_ui_slack_add_workspace')}
        <ExternalLink className="size-4" aria-hidden />
      </AddButton>
    </div>
  );
  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogContent
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          focus();
        }}
        focusOutline="hidden"
        className="@container/integration flex max-h-[90dvh] w-11/12 max-w-xl flex-col gap-6"
        showCloseButton={false}
        data-testid={`integration-dialog-${provider}`}
      >
        <OGDialogHeader className="flex-row items-center gap-3 space-y-0 text-start @max-[15rem]/integration:-mx-4 @max-[15rem]/integration:flex-wrap @max-[15rem]/integration:gap-1">
          {name || (adding && !empty) ? (
            <Button
              variant="quiet"
              size="icon-xs"
              aria-label={localize('com_ui_back')}
              onClick={back}
            >
              <ChevronLeft className="size-5 rtl:-scale-x-100" aria-hidden />
            </Button>
          ) : (
            <span
              className="border-border-light bg-surface-secondary flex size-10 shrink-0 items-center justify-center rounded-lg border @max-[15rem]/integration:size-6"
              aria-hidden
            >
              <TitleIcon className="size-5" />
            </span>
          )}
          <OGDialogTitle
            ref={titleRef}
            focusOutline="hidden"
            tabIndex={-1}
            className={
              name
                ? 'min-w-0 break-words @max-[15rem]/integration:order-last @max-[15rem]/integration:basis-full'
                : 'min-w-0 break-words @max-[15rem]/integration:flex-1'
            }
          >
            {heading}
          </OGDialogTitle>
          {target && (
            <InfoHoverCard
              label={localize('com_ui_channels_connection_details')}
              text={target.installation ?? target.id}
            />
          )}
          <OGDialogClose asChild>
            <Button
              className="ms-auto"
              variant="quiet"
              size="icon-xs"
              aria-label={localize('com_ui_close')}
            >
              <X className="size-5" aria-hidden />
            </Button>
          </OGDialogClose>
        </OGDialogHeader>
        <Body stable={false} className="@max-[15rem]/integration:-mx-6">
          {github && integrations.isLoading && <Spinner className="mx-auto size-5" />}
          {github && integrationsFailure != null && (
            <ErrorCard
              inline
              message={localize('com_ui_integrations_accounts_error')}
              manualRetryFailed={integrationsFailure.manualRetryFailed}
              action={retryAction(integrationsFailure, localize('com_ui_retry'))}
            />
          )}
          {!unread && (
            <div className="flex flex-col gap-5 [&_a]:max-w-full [&_a]:wrap-anywhere [&_a]:whitespace-normal [&_button]:max-w-full [&_button]:wrap-anywhere [&_button]:whitespace-normal">
              {failure != null && (
                <Alert variant="warning">{setupErrorText(localize, failure, title)}</Alert>
              )}
              {github && integrations.data?.cleanupFailed && (
                <ErrorCard
                  variant="warning"
                  message={localize('com_ui_integrations_cleanup_failed')}
                  dismissBusy={clearNotice.isLoading}
                  onDismiss={() =>
                    clearNotice.mutate(integrations.data?.cleanupNotice, {
                      onSuccess: (result) => {
                        if (result?.cleanupFailed) return;
                        if (!hasOtherBody) {
                          onOpenChange(false);
                        } else {
                          titleRef.current?.focus();
                        }
                      },
                      onError: () => notify.error('com_ui_integrations_cleanup_dismiss_error'),
                    })
                  }
                />
              )}
              {blocked && <Alert variant="warning">{localize('com_ui_events_error')}</Alert>}
              {signIn.error && !inlineSignInError && (
                <Alert variant="warning">
                  {signInErrorText(localize, signIn.error, targetAccount)}
                </Alert>
              )}
              {access && listFailure != null && (
                <ErrorCard
                  inline
                  message={localize('com_ui_events_connections_error')}
                  manualRetryFailed={listFailure.manualRetryFailed}
                  action={retryAction(listFailure, localize('com_ui_retry'))}
                />
              )}
              {connecting && (
                <Connect
                  features={features}
                  tokens={addable}
                  privateOption={optionalPrivate}
                  signIn={signIn}
                  onCancel={() => {
                    signIn.clear();
                    back();
                    if (!adding) onOpenChange(false);
                  }}
                  onAdded={() => {
                    back();
                    notify.success('com_ui_events_connected');
                  }}
                />
              )}
              {!connecting &&
                target &&
                item(target, {
                  action:
                    accountAction ||
                    (target.kind === 'github_token' && (
                      <Disconnect connection={target} canManage={canManage} onDone={leaveManage} />
                    )),
                })}
              {!connecting && !target && person && (
                <div className="flex justify-end">{accountAction}</div>
              )}
              {managing && <ConnectedAccounts compact managing connectRef={connectRef} />}
              {!connecting && !name && (
                <>
                  {words.account &&
                    (legacy || accounts.length > 0 || signsIn || tokens.length > 0) && (
                      <Part
                        id={`${id}-accounts`}
                        title={localize(
                          signsIn || tokens.length || accounts.length > 1
                            ? 'com_ui_integrations_accounts'
                            : 'com_ui_integrations_your_account',
                        )}
                        about={
                          !used && github && (accounts.length > 0 || legacyShown)
                            ? localize('com_ui_integrations_account_unused')
                            : undefined
                        }
                      >
                        {legacy && (
                          <ConnectedAccounts
                            compact
                            connectedOnly={pullsHere}
                            connectRef={connectRef}
                            onManage={() => setSelected(grant)}
                          />
                        )}
                        <ul className="flex flex-col gap-3 empty:hidden">
                          {accounts.map((one) => (
                            <li
                              key={one.id}
                              className="flex flex-col gap-2"
                              data-testid="integration-account"
                            >
                              <AccountRow
                                manageId={`${id}-${one.id}-manage`}
                                account={one}
                                features={features}
                                signIn={signIn}
                                privateOption={optionalPrivate}
                                idle={stray}
                                connection={backing.get(one.id)}
                                busy={mark.isLoading || remove.isLoading}
                                onResume={
                                  canManage
                                    ? (connection, done) => update(connection, 'active', done)
                                    : undefined
                                }
                                canRetry={list.data != null && listFailure == null}
                                reading={list.isFetching}
                                onManage={() => setSelected(one.id)}
                              />
                              <Faults connection={backing.get(one.id)} />
                            </li>
                          ))}
                          {rows(tokens)}
                        </ul>
                        {pullsHere && <Pulls accounts={accounts} />}
                        {!pending && (signsIn || addable) && add}
                      </Part>
                    )}
                  {github &&
                    !signsIn &&
                    !legacy &&
                    !accounts.length &&
                    !tokens.length &&
                    addable && (
                      <>
                        {canManage && !app && (
                          <Alert variant="info" className="@container wrap-anywhere">
                            {localize('com_ui_github_no_app')}{' '}
                            <div className={recovery}>
                              <Button variant="alert-action" size="bare" asChild>
                                <a
                                  href="https://www.librechat.ai/docs/configuration/github_integration"
                                  target="_blank"
                                  rel="noopener noreferrer"
                                >
                                  {localize('com_ui_github_guide')}
                                  <ExternalLink className="size-4" aria-hidden />
                                </a>
                              </Button>
                            </div>
                          </Alert>
                        )}
                        {add}
                      </>
                    )}
                  {access &&
                    words.shared &&
                    (organizations.length > 0 || installable || (app && !signsIn)) && (
                      <Part title={localize(words.shared)}>
                        <ul className="flex flex-col gap-3">{rows(organizations)}</ul>
                        {!installable && !organizations.length && (
                          <span className="text-text-secondary text-sm">
                            {localize('com_ui_integrations_app_missing')}
                          </span>
                        )}
                        {actions}
                      </Part>
                    )}
                  {followed && (
                    <Follow
                      state={{
                        account,
                        connections: sends,
                        canManage,
                        installable,
                        app,
                        tokens: addable,
                        lapsed,
                      }}
                    />
                  )}
                </>
              )}
            </div>
          )}
        </Body>
      </OGDialogContent>
    </OGDialog>
  );
}
