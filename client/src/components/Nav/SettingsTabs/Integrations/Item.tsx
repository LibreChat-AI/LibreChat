import { useRef, useState } from 'react';
import { Alert, Button } from '@librechat/client';
import { PermissionBits } from 'librechat-data-provider';
import { Pause, Play, Trash2, Unplug, ExternalLink } from 'lucide-react';
import type { AdminConnection } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { Line, Notice, Picture, recovery } from '~/components/Nav/Settings/Place';
import { useEventTokenMutations } from '~/data-provider/Events';
import useNotify from '~/components/Channels/useNotify';
import { Hooks } from '~/components/Events/Tokens';
import Share from '~/components/Events/Share';
import { useLocalize } from '~/hooks';
import { isHeld } from './Follow';
import Confirm from './Confirm';

export function Paused({
  id,
  busy,
  onResume,
}: {
  id: string;
  busy: boolean;
  onResume: () => void;
}) {
  const localize = useLocalize();
  return (
    <Notice
      text={localize('com_ui_integrations_paused')}
      action={
        <Button
          type="button"
          variant="alert-action"
          size="bare"
          aria-labelledby={`${id}-resume ${id}`}
          id={`${id}-resume`}
          disabled={busy}
          onClick={onResume}
        >
          <Play className="size-4" aria-hidden />
          {localize('com_ui_events_connection_resume')}
        </Button>
      }
    />
  );
}

/**
 * One event connection as a row: an organization's install, or an account that delivers events
 * itself. Its actions are Resume while it is suspended here, and Manage, which opens its own
 * view when there is more to see or do there: webhook health, sharing, suspending, removing.
 */
export function Item({
  id,
  connection,
  provider,
  onManage,
  canManage,
  busy,
  onMark,
  onRemove,
  removeError,
  onRemoveReset,
  markError,
  action,
}: {
  /** Names the row's actions, together with their own labels. */
  id: string;
  connection: AdminConnection;
  /** The provider's name, for a connection that is paused on its side. */
  provider: string;
  /** Present on the list, omitted in the management view. */
  onManage?: () => void;
  canManage: boolean;
  busy: boolean;
  onMark: (status: AdminConnection['status'], done?: () => void) => void;
  onRemove: (done: () => void) => void;
  /** Why the last removal of this item failed, shown in its confirmation. */
  removeError?: string;
  onRemoveReset: () => void;
  /** Why the last Suspend or Resume of this item failed, shown in its dialog. */
  markError?: string;
  action?: ReactNode;
}) {
  const localize = useLocalize();

  const [removing, setRemoving] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const removeRef = useRef<HTMLButtonElement | null>(null);
  const name = connection.name ?? connection.account.name;
  const token = connection.kind === 'github_token';
  const active = connection.status === 'active';
  const held = connection.operatorSuspended ?? !active;
  const shares = ((connection.access?.permissions ?? 0) & PermissionBits.SHARE) !== 0;
  const hooks = token && (connection.hooks?.length ?? 0) > 0;
  const opens =
    canManage ||
    shares ||
    hooks ||
    (token && ((connection.access?.permissions ?? 0) & PermissionBits.DELETE) !== 0);
  const resume = canManage && isHeld(connection);
  const Toggle = held ? Play : Pause;
  let note = token ? localize('com_ui_events_connection_token') : undefined;
  if (!active) {
    note = isHeld(connection)
      ? localize('com_ui_integrations_paused')
      : localize('com_ui_integrations_paused_on', { 0: provider });
  }
  if (onManage)
    return (
      <li className="flex flex-col gap-2" data-testid="event-connection">
        <Line
          healthy={active && !connection.hooks?.some((hook) => hook.status === 'failed')}
          id={id}
          picture={<Picture square={!token} name={name} avatar={connection.avatar} dim={!active} />}
          name={name}
          muted={!active}
          note={resume ? undefined : note}
        >
          {opens && (
            <Button
              ref={triggerRef}
              id={`${id}-manage`}
              size="sm"
              type="button"
              variant="outline"
              aria-labelledby={`${id}-manage ${id}`}
              onClick={onManage}
            >
              {localize('com_ui_manage')}
            </Button>
          )}
        </Line>
        {resume && (
          <Paused
            id={id}
            busy={busy}
            onResume={() => onMark('active', () => triggerRef.current?.focus())}
          />
        )}
        <Faults connection={connection} />
      </li>
    );
  return (
    <>
      {token && <Hooks hooks={connection.hooks} />}
      {markError && <Alert variant="warning">{markError}</Alert>}
      <div className="flex flex-wrap items-center gap-2">
        <Share access={connection.access} name={name} canManage={canManage} footer compact />
        <div className="ms-auto flex flex-wrap justify-end gap-2">
          {canManage && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => onMark(held ? 'active' : 'suspended')}
            >
              <Toggle className="size-4" aria-hidden />
              {localize(held ? 'com_ui_events_connection_resume' : 'com_ui_integrations_pause')}
            </Button>
          )}
          {canManage && !token && (
            <Button
              ref={removeRef}
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => setRemoving(true)}
            >
              <Trash2 className="size-4" aria-hidden />
              {localize('com_ui_remove')}
            </Button>
          )}
          {action}
        </div>
      </div>
      <Confirm
        open={removing}
        triggerRef={removeRef}
        connection={connection.id}
        title={localize('com_ui_events_connection_remove')}
        action={localize('com_ui_remove')}
        pending={busy}
        error={removeError}
        onOpenChange={(next) => {
          setRemoving(next);
          onRemoveReset();
        }}
        onConfirm={() => onRemove(() => setRemoving(false))}
      />
    </>
  );
}

/** Disconnect for a GitHub account connected by token, for its owner or whoever manages events. */
export function Disconnect({
  connection,
  canManage,
  onDone,
}: {
  onDone: () => void;
  connection: AdminConnection;
  canManage: boolean;
}) {
  const localize = useLocalize();
  const { remove } = useEventTokenMutations();
  const notify = useNotify();
  const [confirming, setConfirming] = useState(false);
  const disconnectRef = useRef<HTMLButtonElement | null>(null);
  const name = connection.name ?? connection.account.name;
  const removable =
    canManage || ((connection.access?.permissions ?? 0) & PermissionBits.DELETE) !== 0;
  if (!removable) {
    return null;
  }
  return (
    <>
      <Button
        ref={disconnectRef}
        type="button"
        variant="outline"
        size="sm"
        aria-label={localize('com_ui_pr_account_disconnect_aria', { 0: name })}
        onClick={() => setConfirming(true)}
      >
        <Unplug className="size-4" aria-hidden />
        {localize('com_ui_pr_account_disconnect')}
      </Button>
      <Confirm
        open={confirming}
        triggerRef={disconnectRef}
        connection={connection.id}
        title={localize('com_ui_pr_account_disconnect_title', { 0: name })}
        action={localize('com_ui_pr_account_disconnect')}
        pending={remove.isLoading}
        error={remove.isError ? localize('com_ui_pr_account_disconnect_error') : undefined}
        onOpenChange={(next) => {
          setConfirming(next);
          remove.reset();
        }}
        onConfirm={() =>
          remove.mutate(connection.id, {
            onSuccess: () => {
              setConfirming(false);
              onDone();
              notify.success('com_ui_channel_links_disconnected');
            },
          })
        }
      />
    </>
  );
}

export function Faults({ connection }: { connection?: AdminConnection }) {
  const localize = useLocalize();
  const failed = connection?.hooks?.filter((hook) => hook.status === 'failed');
  const path = connection?.integration ? 'applications' : 'tokens';
  const href = `https://github.com/settings/${path}`;
  return failed?.length ? (
    <Alert variant="warning" className="@container wrap-anywhere">
      <Hooks hooks={failed} />
      <div className={recovery}>
        <Button variant="alert-action" size="bare" asChild>
          <a href={href} target="_blank" rel="noopener noreferrer">
            {localize('com_ui_pr_open_in_github')}
            <ExternalLink className="size-3" aria-hidden />
          </a>
        </Button>
      </div>
    </Alert>
  ) : null;
}
