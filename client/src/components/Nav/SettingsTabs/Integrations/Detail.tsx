import { useId, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { useAtomValue, useSetAtom } from 'jotai';
import { Download, KeyRound, Link2, Plus } from 'lucide-react';
import {
  Alert,
  Button,
  Switch,
  Spinner,
  OGDialog,
  DropdownPopup,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogContent,
  OGDialogTemplate,
} from '@librechat/client';
import type {
  AdminConnection,
  EventSetupAccess,
  PullRequestProvider,
} from 'librechat-data-provider';
import type { ButtonHTMLAttributes, ComponentProps, RefObject } from 'react';
import type { TranslationKeys } from '~/hooks';
import {
  useIntegrationSignIn,
  AccountActions,
  useAccountLine,
  NoAccount,
  signInUse,
} from './Accounts';
import ConnectedAccounts, { PROVIDERS } from '~/components/Nav/Settings/ConnectedAccounts';
import { useEventSetupMutations, useEventSetupConnections } from '~/data-provider/Events';
import { Blank, Line, Part } from '~/components/Nav/Settings/Place';
import { useIntegrationsQuery } from '~/data-provider/Integrations';
import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import { usePullRequestConnectionQuery } from '~/data-provider';
import { settingsOpenAtom } from '~/components/Nav/Settings';
import { ProviderIcon } from '~/components/Events/Provider';
import { setupErrorText } from '~/components/Events/errors';
import { leave } from '~/components/Events/pending';
import Tokens from '~/components/Events/Tokens';
import { Disconnect, Item } from './Item';
import { useLocalize } from '~/hooks';
import { setups } from './setups';
import Follow from './Follow';

type Provider = PullRequestProvider | 'linear';

/** What each provider calls its parts: what the caller's account is for, and who sends events. */
const WORDS: Record<
  Provider,
  { account?: TranslationKeys; shared?: { title: TranslationKeys; about: TranslationKeys } }
> = {
  github: {
    account: 'com_ui_integrations_account_about',
    shared: {
      title: 'com_ui_integrations_organizations',
      about: 'com_ui_integrations_organizations_about',
    },
  },
  gitlab: { account: 'com_ui_integrations_account_about_merge' },
  bitbucket: { account: 'com_ui_integrations_account_about' },
  linear: {
    shared: {
      title: 'com_ui_integrations_workspaces',
      about: 'com_ui_integrations_workspaces_about',
    },
  },
};

/** One way to add a connection: a menu entry, or the whole button when it is the only way. */
interface Way {
  label: string;
  icon: JSX.Element;
  dialog?: boolean;
  onClick: () => void;
}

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
  const [menu, setMenu] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const addRef = useRef<HTMLButtonElement | null>(null);
  const tokenRef = useRef<HTMLButtonElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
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
  const githubProvider = integrations.data?.providers.find((one) => one.provider === 'github');
  const features =
    githubProvider?.features.filter((one) => one === 'pulls' || (one === 'events' && addable)) ??
    [];
  const [includePrivate, setIncludePrivate] = useState(false);
  const optionalPrivate = github && githubProvider?.client === 'oauth_app' && features.length > 0;
  const signIn = useIntegrationSignIn(optionalPrivate && includePrivate);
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
  const accountLine = useAccountLine(
    pullsHere && accounts.filter((one) => one.features.pulls).length > 1,
    stray,
  );
  const backing = new Map(
    connections.flatMap((one) =>
      one.kind === 'github_token' && one.integration != null
        ? [[one.integration, one] as const]
        : [],
    ),
  );
  /** A token connection an account backs is listed as that account, not once more here. */
  const shared = connections.filter(
    (one) => one.integration == null || !accounts.some((acct) => acct.id === one.integration),
  );
  /** Where users sign in to GitHub, a pull request sign-in is listed as the account the server
   *  linked it to; until then only a connected one is listed, so it can still be disconnected. */
  const legacy = pull && !(pullsHere && accounts.some((one) => one.linked));
  const legacyShown = legacy && (!pullsHere || status.data?.connected === true);
  const vacant = signsIn && accounts.length === 0 && !legacyShown;
  const people = accounts.length + (legacyShown || vacant ? 1 : 0);
  const title =
    provider === 'linear'
      ? localize('com_ui_events_provider_linear')
      : localize(PROVIDERS[provider].name);
  const Icon = provider === 'linear' ? null : PROVIDERS[provider].Icon;
  const failure: unknown = install.error ?? mark.error ?? remove.error;

  const go = (url: string) => {
    if (leaveGuard != null) {
      onOpenChange(false);
      setSettingsOpen(false);
      leaveGuard(() => window.location.assign(url));
      return;
    }
    window.location.assign(url);
  };

  /** Installs the app, or (`authorize`) binds an installation that already exists. */
  const start = (link: 'url' | 'authorize') => {
    if (setup == null) return;
    setBlocked(false);
    install.mutate(setup, { onSuccess: (links) => setBlocked(!leave(links[link], go)) });
  };

  const item = (
    connection: AdminConnection,
    extra?: Pick<ComponentProps<typeof Item>, 'line' | 'action'>,
  ) => (
    <Item
      key={connection.id}
      id={`${id}-${connection.id}`}
      connection={connection}
      provider={title}
      canManage={canManage}
      busy={mark.isLoading || remove.isLoading}
      onMark={(next, done) =>
        mark.mutate({ id: connection.id, status: next }, { onSuccess: () => done?.() })
      }
      onRemove={(done) => remove.mutate(connection.id, { onSuccess: done })}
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

  const link: Way = {
    label: localize('com_ui_integrations_link_install'),
    icon: <Link2 className="size-4" aria-hidden="true" />,
    onClick: () => start('authorize'),
  };
  const token: Way = {
    label: localize('com_ui_events_way_github_token'),
    icon: <KeyRound className="size-4" aria-hidden="true" />,
    dialog: true,
    onClick: () => setAdding(true),
  };
  const ways: Way[] = [
    ...(installable
      ? [
          {
            label: localize('com_ui_integrations_install_another'),
            icon: <Download className="size-4" aria-hidden="true" />,
            onClick: () => start('url'),
          },
          ...(github ? [link] : []),
        ]
      : []),
    ...(addable ? [token] : []),
  ];
  const plus = <Plus className="size-4" aria-hidden="true" />;

  /** Adding one more, once there is one; the empty place carries the button before that. */
  const addButton = (props: ComponentProps<typeof Button>) => (
    <Button
      ref={addRef}
      id={`${id}-add`}
      type="button"
      variant="ghost"
      size="sm"
      className="-me-2 shrink-0"
      aria-labelledby={`${id}-add ${id}-shared`}
      disabled={install.isLoading}
      {...props}
    >
      {install.isLoading ? <Spinner className="size-4" aria-hidden="true" /> : plus}
      {localize('com_ui_add')}
    </Button>
  );
  let addShared: JSX.Element | undefined;
  if (shared.length > 0 && ways.length === 1) {
    const [way] = ways;
    addShared = addButton({
      onClick: way.onClick,
      'aria-haspopup': way.dialog === true ? 'dialog' : undefined,
    });
  } else if (shared.length > 0 && ways.length > 1) {
    addShared = (
      <DropdownPopup
        menuId={`${id}-menu`}
        isOpen={menu}
        setIsOpen={setMenu}
        trigger={<Ariakit.MenuButton render={addButton({})} />}
        items={ways.map(({ label, icon, dialog, onClick }) => ({
          label,
          icon,
          onClick,
          ...(dialog === true && {
            ariaHasPopup: 'dialog' as const,
            hideOnClick: false,
            ref: tokenRef,
            render: (props: ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
          }),
        }))}
      />
    );
  }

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
    !list.isError &&
    !integrations.isError &&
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

  let about: TranslationKeys = 'com_ui_integrations_organizations_about';
  if (lookups && words.account) {
    about = words.account;
  } else if (!used && (accounts.length > 0 || legacyShown)) {
    about = 'com_ui_integrations_account_unused';
  }
  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogContent
        ref={contentRef}
        /** The dialog itself takes focus, so opening it announces the provider, not a button. */
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          contentRef.current?.focus();
        }}
        focusOutline="hidden"
        className="w-11/12 max-w-md"
        showCloseButton={true}
        data-testid={`integration-dialog-${provider}`}
      >
        <OGDialogHeader>
          <OGDialogTitle>
            <span className="text-text-primary flex items-center gap-3">
              <span aria-hidden="true">
                {Icon != null ? (
                  <Icon className="size-5" />
                ) : (
                  <ProviderIcon provider="linear" className="size-5" />
                )}
              </span>
              {title}
            </span>
          </OGDialogTitle>
        </OGDialogHeader>
        {/** The side padding keeps focus rings, and buttons aligned by their text, inside what
         *  scrolls: anything sticking out would be cut off and could be scrolled to sideways. */}
        <div className="-mx-2 flex max-h-[70vh] flex-col gap-6 overflow-y-auto px-2 pb-1">
          {failure != null && (
            <Alert variant="error">{setupErrorText(localize, failure, title)}</Alert>
          )}
          {github && accounts.some((one) => one.disconnectFailed) && (
            <Alert variant="error">{localize('com_ui_integrations_disconnect_unchanged')}</Alert>
          )}
          {github && integrations.data?.cleanupFailed && (
            <Alert variant="warning">{localize('com_ui_integrations_cleanup_failed')}</Alert>
          )}
          {blocked && <Alert variant="error">{localize('com_ui_events_error')}</Alert>}
          {signIn.error != null && <Alert variant="error">{localize(signIn.error)}</Alert>}
          {words.account != null &&
            (legacy || accounts.length > 0 || signsIn || (github && integrations.isError)) && (
              <Part
                id={`${id}-accounts`}
                title={localize(
                  people > 1
                    ? 'com_ui_integrations_your_accounts'
                    : 'com_ui_integrations_your_account',
                )}
                about={localize(pending ? 'com_ui_integrations_close_pending' : about)}
                action={
                  signsIn && !vacant && !pending ? (
                    <Button
                      id={`${id}-add-account`}
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="-me-2 shrink-0"
                      aria-labelledby={`${id}-add-account ${id}-accounts`}
                      disabled={signIn.busy}
                      aria-busy={signIn.busy}
                      onClick={() => signIn.start(features)}
                    >
                      {signIn.busy ? <Spinner className="size-4" aria-hidden="true" /> : plus}
                      {localize('com_ui_add')}
                    </Button>
                  ) : undefined
                }
              >
                {github && integrations.isError && (
                  <Unread
                    text={localize('com_ui_integrations_accounts_error')}
                    busy={integrations.isFetching}
                    onRetry={() => void integrations.refetch()}
                  />
                )}
                {legacy && <ConnectedAccounts compact connectedOnly={pullsHere} />}
                {vacant && (
                  <NoAccount
                    provider={title}
                    signIn={signIn}
                    onStart={() => signIn.start(features)}
                  />
                )}
                {accounts.length > 0 && (
                  <ul className="flex flex-col gap-2">
                    {accounts.map((one) => {
                      const backed = one.disconnecting ? undefined : backing.get(one.id);
                      const line = accountLine(one);
                      const labelId = `${id}-${backed?.id ?? one.id}`;
                      const action = (
                        <AccountActions
                          account={one}
                          labelId={labelId}
                          connection={backed?.id}
                          signIn={signIn}
                          features={features}
                        />
                      );
                      return backed != null ? (
                        item(backed, { line, action })
                      ) : (
                        <li key={one.id} data-testid="integration-account">
                          <Line id={labelId} {...line}>
                            {action}
                          </Line>
                        </li>
                      );
                    })}
                  </ul>
                )}
                {optionalPrivate && !pending && (
                  <label className="text-text-secondary flex items-center gap-2 text-sm">
                    <Switch
                      checked={includePrivate}
                      onCheckedChange={setIncludePrivate}
                      aria-label={localize('com_ui_integrations_private')}
                    />
                    {localize('com_ui_integrations_private')}
                  </label>
                )}
              </Part>
            )}
          {access != null &&
            words.shared != null &&
            (shared.length > 0 || app || addable || list.isError) && (
              <Part
                id={`${id}-shared`}
                title={localize(words.shared.title)}
                about={localize(words.shared.about)}
                action={addShared}
              >
                {list.isError && (
                  <Unread
                    square
                    text={localize('com_ui_events_connections_error')}
                    busy={list.isFetching}
                    onRetry={() => void list.refetch()}
                  />
                )}
                {shared.length > 0 && (
                  <ul className="flex flex-col gap-2">
                    {shared.map((one) =>
                      item(
                        one,
                        one.kind === 'github_token'
                          ? { action: <Disconnect connection={one} canManage={canManage} /> }
                          : undefined,
                      ),
                    )}
                  </ul>
                )}
                {shared.length === 0 && (app || addable) && (
                  <div className="flex flex-col gap-1">
                    <Line
                      muted
                      picture={<Blank square />}
                      name={localize(
                        app ? 'com_ui_integrations_app_missing' : 'com_ui_pr_account_not_connected',
                      )}
                    >
                      {installable && (
                        <Button
                          type="button"
                          variant="submit"
                          size="sm"
                          disabled={install.isLoading}
                          aria-busy={install.isLoading}
                          onClick={() => start('url')}
                        >
                          {install.isLoading && <Spinner className="size-4" aria-hidden="true" />}
                          {localize('com_ui_integrations_install')}
                        </Button>
                      )}
                      {!app && (
                        <Button
                          ref={addRef}
                          type="button"
                          variant="submit"
                          size="sm"
                          aria-haspopup="dialog"
                          onClick={token.onClick}
                        >
                          {token.label}
                        </Button>
                      )}
                    </Line>
                    {app && (addable || (installable && github)) && (
                      <div className="flex flex-wrap gap-x-4 ps-11 text-xs">
                        {installable && github && (
                          <Button
                            type="button"
                            variant="inline-link"
                            disabled={install.isLoading}
                            onClick={link.onClick}
                          >
                            {link.label}
                          </Button>
                        )}
                        {addable && (
                          <Button
                            ref={addRef}
                            type="button"
                            variant="inline-link"
                            aria-haspopup="dialog"
                            onClick={token.onClick}
                          >
                            {localize('com_ui_events_way_github_token_instead')}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                )}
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
        </div>
        {addable && (
          <OGDialog open={adding} onOpenChange={setAdding} triggerRef={menu ? tokenRef : addRef}>
            <OGDialogTemplate
              title={localize('com_ui_events_token_title')}
              className="w-11/12 max-w-lg"
              main={<Tokens />}
            />
          </OGDialog>
        )}
      </OGDialogContent>
    </OGDialog>
  );
}

/** A list that could not be read: nothing is claimed about it, and it can be read again. */
function Unread({
  text,
  busy,
  square,
  onRetry,
}: {
  text: string;
  busy: boolean;
  square?: boolean;
  onRetry: () => void;
}) {
  const localize = useLocalize();
  return (
    <Line live muted picture={<Blank square={square} />} name={text}>
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-disabled={busy}
        aria-busy={busy}
        onClick={() => {
          if (!busy) onRetry();
        }}
      >
        {busy && <Spinner className="size-4" aria-hidden="true" />}
        {localize('com_ui_retry')}
      </Button>
    </Line>
  );
}
