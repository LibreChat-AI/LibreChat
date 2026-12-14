import { useRef, useState } from 'react';
import { Plus, Play, Pause } from 'lucide-react';
import { useAtomValue, useSetAtom } from 'jotai';
import { PermissionBits } from 'librechat-data-provider';
import {
  Chip,
  Alert,
  Button,
  OGDialog,
  InfoHoverCard,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogContent,
  OGDialogTemplate,
} from '@librechat/client';
import type { AdminConnection, EventSetupAccess } from 'librechat-data-provider';
import type { PullRequestProvider } from 'librechat-data-provider';
import type { ReactNode, RefObject } from 'react';
import {
  useEventSetupMutations,
  useEventTokenMutations,
  useEventConnectionUsage,
  useEventSetupConnections,
} from '~/data-provider/Events';
import ConnectedAccounts, { PROVIDERS } from '~/components/Nav/Settings/ConnectedAccounts';
import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import { settingsOpenAtom } from '~/components/Nav/Settings';
import { ProviderIcon } from '~/components/Events/Provider';
import { setupErrorText } from '~/components/Events/errors';
import Tokens, { Hooks } from '~/components/Events/Tokens';
import { leave } from '~/components/Events/pending';
import Share from '~/components/Events/Share';
import { useLocalize } from '~/hooks';
import Confirm from './Confirm';

type Provider = PullRequestProvider | 'linear';

const headingClass =
  'text-text-secondary flex items-center gap-1.5 text-xs font-medium tracking-wide uppercase';

/**
 * One provider's dialog: the caller's own accounts (the pull request sign-in and GitHub token
 * connections), then the installs made for the whole organization.
 */
export default function Detail({
  open,
  provider,
  access,
  pull,
  onOpenChange,
  triggerRef,
}: {
  open: boolean;
  provider: Provider;
  /** Absent when the caller may not read event connections. */
  access?: EventSetupAccess;
  /** Whether the pull request sign-in is for this provider. */
  pull: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
}) {
  const localize = useLocalize();
  const leaveGuard = useAtomValue(leaveGuardAtom);
  const setSettingsOpen = useSetAtom(settingsOpenAtom);
  const list = useEventSetupConnections(access != null);
  const { install, mark, remove } = useEventSetupMutations();
  const [adding, setAdding] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const addRef = useRef<HTMLButtonElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const github = provider === 'github';
  const setup = provider === 'github' || provider === 'linear' ? provider : null;
  const connections = (list.data?.connections ?? []).filter((one) => one.provider === setup);
  const tokens = connections.filter((one) => one.kind === 'github_token');
  const installs = connections.filter((one) => one.kind !== 'github_token');
  const offer = list.data?.providers?.find((one) => one.provider === setup);
  const installable = access?.manage === true && offer?.configured === true;
  const signIn = list.data?.tokenSignIn;
  const addable = github && access != null && list.data?.tokens === true;
  const canManage = access?.manage === true;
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

  const item = (connection: AdminConnection, action?: ReactNode) => (
    <Item
      key={connection.id}
      connection={connection}
      canManage={canManage}
      busy={mark.isLoading || remove.isLoading}
      onMark={(status) => mark.mutate({ id: connection.id, status })}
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
      action={action}
    />
  );

  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogContent
        ref={contentRef}
        /** The dialog itself takes focus, so the first Info hint does not open its card over the rows. */
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          contentRef.current?.focus();
        }}
        className="w-11/12 max-w-md"
        showCloseButton={true}
        data-testid={`integration-dialog-${provider}`}
      >
        <OGDialogHeader>
          <OGDialogTitle>
            <span className="flex items-center gap-3">
              <span
                className="border-border-light text-text-primary flex size-8 shrink-0 items-center justify-center rounded-lg border"
                aria-hidden="true"
              >
                {Icon != null ? (
                  <Icon className="size-4" />
                ) : (
                  <ProviderIcon provider="linear" className="size-4" />
                )}
              </span>
              {title}
            </span>
          </OGDialogTitle>
        </OGDialogHeader>
        <div className="flex max-h-[70vh] flex-col gap-6 overflow-y-auto">
          {failure != null && (
            <Alert variant="error">{setupErrorText(localize, failure, title)}</Alert>
          )}
          {blocked && <Alert variant="error">{localize('com_ui_events_error')}</Alert>}
          {list.isError && (
            <div className="flex flex-col items-start gap-2">
              <Alert variant="error">{localize('com_ui_events_connections_error')}</Alert>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={list.isFetching}
                onClick={() => void list.refetch()}
              >
                {localize('com_ui_retry')}
              </Button>
            </div>
          )}
          {(pull || tokens.length > 0 || addable) && (
            <section className="flex flex-col gap-2">
              <h3 className={headingClass}>{localize('com_ui_integrations_accounts')}</h3>
              {pull && <ConnectedAccounts compact />}
              {tokens.length > 0 && (
                <ul className="flex flex-col gap-2">
                  {tokens.map((connection) =>
                    item(connection, <Disconnect connection={connection} canManage={canManage} />),
                  )}
                </ul>
              )}
              {addable && (
                <span className="flex flex-wrap gap-2">
                  <Button
                    ref={signIn == null ? addRef : undefined}
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="-ms-2"
                    aria-haspopup={signIn == null ? 'dialog' : undefined}
                    onClick={() => (signIn != null ? leave(signIn, go) : setAdding(true))}
                  >
                    <Plus className="size-4" aria-hidden="true" />
                    {localize('com_ui_integrations_add_account')}
                  </Button>
                  {signIn != null && (
                    <Button
                      ref={addRef}
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-haspopup="dialog"
                      onClick={() => setAdding(true)}
                    >
                      {localize('com_ui_events_way_github_token_instead')}
                    </Button>
                  )}
                </span>
              )}
            </section>
          )}
          {access != null && setup != null && (installs.length > 0 || installable) && (
            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className={headingClass}>
                  {localize('com_ui_integrations_organization')}
                  <InfoHoverCard text={localize('com_ui_integrations_organization_info')} />
                </h3>
                {installable && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={install.isLoading}
                    aria-busy={install.isLoading}
                    onClick={() => start('url')}
                  >
                    {localize('com_ui_integrations_install_app')}
                  </Button>
                )}
              </div>
              {installs.length > 0 && (
                <ul className="flex flex-col gap-2">{installs.map((one) => item(one))}</ul>
              )}
              {installable && github && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="self-start"
                  disabled={install.isLoading}
                  onClick={() => start('authorize')}
                >
                  {localize('com_ui_events_connect_installed')}
                </Button>
              )}
            </section>
          )}
        </div>
        {addable && (
          <OGDialog open={adding} onOpenChange={setAdding} triggerRef={addRef}>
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

/**
 * One account or install as a compact row: initials, name, a chip only when it is not active,
 * and the row's one action. Its name opens the item's own dialog when there is more to see or
 * do there: webhook health, sharing, Suspend or Resume, and removing an install.
 */
function Item({
  connection,
  canManage,
  busy,
  onMark,
  onRemove,
  removeError,
  onRemoveReset,
  markError,
  action,
}: {
  connection: AdminConnection;
  canManage: boolean;
  busy: boolean;
  onMark: (status: AdminConnection['status']) => void;
  onRemove: (done: () => void) => void;
  /** Why the last removal of this item failed, shown in its confirmation. */
  removeError?: string;
  onRemoveReset: () => void;
  /** Why the last Suspend or Resume of this item failed, shown in its dialog. */
  markError?: string;
  action?: ReactNode;
}) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const usage = useEventConnectionUsage(connection.id, removing);
  const name = connection.name ?? connection.account.name;
  const token = connection.kind === 'github_token';
  const active = connection.status === 'active';
  const held = connection.operatorSuspended ?? !active;
  const shares = ((connection.access?.permissions ?? 0) & PermissionBits.SHARE) !== 0;
  const hooks = token && (connection.hooks?.length ?? 0) > 0;
  const opens = canManage || shares || hooks;
  const label = <span className="text-text-primary truncate text-sm font-normal">{name}</span>;
  return (
    <li data-testid="event-connection" className="flex min-h-9 items-center gap-3">
      <span
        className="bg-surface-tertiary text-text-secondary text-2xs flex size-6 shrink-0 items-center justify-center rounded-full font-medium uppercase"
        aria-hidden="true"
      >
        {name.replace(/^@/, '').slice(0, 2)}
      </span>
      {opens ? (
        <Button
          ref={triggerRef}
          type="button"
          variant="ghost"
          size="sm"
          aria-haspopup="dialog"
          className="-ms-3 min-w-0 justify-start"
          onClick={() => setOpen(true)}
        >
          {label}
        </Button>
      ) : (
        label
      )}
      <span className="ms-auto flex shrink-0 items-center gap-2">
        {!active && <Chip tone="warning">{localize('com_ui_events_connection_suspended')}</Chip>}
        {!token && active && (
          <Chip tone="neutral">{localize('com_ui_events_connection_active')}</Chip>
        )}
        {action}
      </span>
      {opens && (
        <OGDialog open={open} onOpenChange={setOpen} triggerRef={triggerRef}>
          <OGDialogTemplate
            className="w-11/12 max-w-md"
            title={name}
            showCancelButton={false}
            showCloseButton={true}
            main={
              hooks || markError != null ? (
                <div className="flex flex-col gap-3">
                  {hooks && <Hooks hooks={connection.hooks} />}
                  {markError != null && <Alert variant="error">{markError}</Alert>}
                </div>
              ) : undefined
            }
            leftButtons={
              <>
                {canManage && !token && (
                  <Button type="button" variant="destructive" onClick={() => setRemoving(true)}>
                    {localize('com_ui_remove')}
                  </Button>
                )}
                <Share access={connection.access} name={name} canManage={canManage} />
              </>
            }
            buttons={
              canManage && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => onMark(held ? 'active' : 'suspended')}
                >
                  {held ? (
                    <Play className="size-4" aria-hidden="true" />
                  ) : (
                    <Pause className="size-4" aria-hidden="true" />
                  )}
                  {localize(
                    held ? 'com_ui_events_connection_resume' : 'com_ui_events_connection_suspend',
                  )}
                </Button>
              )
            }
          />
          <Confirm
            open={removing}
            title={localize('com_ui_events_connection_remove')}
            action={localize('com_ui_remove')}
            pending={busy}
            error={removeError}
            onOpenChange={(next) => {
              setRemoving(next);
              onRemoveReset();
            }}
            onConfirm={() =>
              onRemove(() => {
                setRemoving(false);
                setOpen(false);
              })
            }
          >
            {usage.data != null &&
              localize('com_ui_events_connection_usage', {
                0: usage.data.subscriptions,
                1: usage.data.watches,
              })}
          </Confirm>
        </OGDialog>
      )}
    </li>
  );
}

/** Disconnect for a GitHub account connected by token, for its owner or whoever manages events. */
function Disconnect({
  connection,
  canManage,
}: {
  connection: AdminConnection;
  canManage: boolean;
}) {
  const localize = useLocalize();
  const { remove } = useEventTokenMutations();
  const [confirming, setConfirming] = useState(false);
  const usage = useEventConnectionUsage(connection.id, confirming);
  const name = connection.name ?? connection.account.name;
  const removable =
    canManage || ((connection.access?.permissions ?? 0) & PermissionBits.DELETE) !== 0;
  if (!removable) {
    return null;
  }
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={localize('com_ui_pr_account_disconnect_aria', { 0: name })}
        onClick={() => setConfirming(true)}
      >
        {localize('com_ui_pr_account_disconnect')}
      </Button>
      <Confirm
        open={confirming}
        title={localize('com_ui_pr_account_disconnect_title', { 0: name })}
        action={localize('com_ui_pr_account_disconnect')}
        pending={remove.isLoading}
        error={remove.isError ? localize('com_ui_pr_account_disconnect_error') : undefined}
        onOpenChange={(next) => {
          setConfirming(next);
          remove.reset();
        }}
        onConfirm={() => remove.mutate(connection.id, { onSuccess: () => setConfirming(false) })}
      >
        {usage.data != null &&
          localize('com_ui_events_connection_usage', {
            0: usage.data.subscriptions,
            1: usage.data.watches,
          })}
      </Confirm>
    </>
  );
}
