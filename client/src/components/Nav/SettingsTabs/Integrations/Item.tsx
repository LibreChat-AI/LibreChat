import { useRef, useState } from 'react';
import { Pause, Play } from 'lucide-react';
import { PermissionBits } from 'librechat-data-provider';
import { Alert, Button, OGDialog, OGDialogTemplate } from '@librechat/client';
import type { AdminConnection } from 'librechat-data-provider';
import type { ComponentProps, ReactNode } from 'react';
import { Line, Picture } from '~/components/Nav/Settings/Place';
import { useEventTokenMutations } from '~/data-provider/Events';
import { Hooks } from '~/components/Events/Tokens';
import Share from '~/components/Events/Share';
import { useLocalize } from '~/hooks';
import { isHeld } from './Follow';
import Confirm from './Confirm';

/**
 * One event connection as a row: an organization's install, or an account that delivers events
 * itself. Its actions are Resume while it is suspended here, and Manage, which opens its own
 * dialog when there is more to see or do there: webhook health, sharing, suspending, removing.
 */
export function Item({
  id,
  connection,
  provider,
  line,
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
  /** How the row reads when it is not simply the connection: the account behind it. */
  line?: Pick<ComponentProps<typeof Line>, 'name' | 'note' | 'muted' | 'picture'>;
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
  const [open, setOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const removeRef = useRef<HTMLButtonElement | null>(null);
  const name = connection.name ?? connection.account.name;
  const token = connection.kind === 'github_token';
  const active = connection.status === 'active';
  const held = connection.operatorSuspended ?? !active;
  const shares = ((connection.access?.permissions ?? 0) & PermissionBits.SHARE) !== 0;
  const hooks = token && (connection.hooks?.length ?? 0) > 0;
  const opens = canManage || shares || hooks;
  const Toggle = held ? Play : Pause;
  const resumable = canManage && isHeld(connection);
  let note = token ? localize('com_ui_events_connection_token') : undefined;
  if (!active) {
    note = isHeld(connection)
      ? localize('com_ui_integrations_paused')
      : localize('com_ui_integrations_paused_on', { 0: provider });
  }
  return (
    <li data-testid="event-connection">
      <Line
        id={id}
        healthy={active && !connection.hooks?.some((hook) => hook.status === 'failed')}
        picture={<Picture square={!token} name={name} avatar={connection.avatar} dim={!active} />}
        name={name}
        muted={!active}
        {...line}
        note={line?.note ?? (line != null && active ? undefined : note)}
      >
        {action}
        {resumable && (
          <Button
            id={`${id}-resume`}
            type="button"
            variant="outline"
            size="sm"
            aria-labelledby={`${id}-resume ${id}`}
            disabled={busy}
            onClick={() => onMark('active', () => triggerRef.current?.focus())}
          >
            {localize('com_ui_events_connection_resume')}
          </Button>
        )}
        {opens && (
          <Button
            ref={triggerRef}
            id={`${id}-manage`}
            type="button"
            variant={resumable || action != null ? 'ghost' : 'outline'}
            size="sm"
            aria-labelledby={`${id}-manage ${id}`}
            aria-haspopup="dialog"
            onClick={() => setOpen(true)}
          >
            {localize('com_ui_manage')}
          </Button>
        )}
      </Line>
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
                  <Button
                    ref={removeRef}
                    type="button"
                    variant="destructive"
                    onClick={() => setRemoving(true)}
                  >
                    {localize('com_ui_remove')}
                  </Button>
                )}
                <Share
                  access={connection.access}
                  name={name}
                  canManage={canManage}
                  footer
                  compact
                />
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
                  <Toggle className="size-4" aria-hidden />
                  {localize(held ? 'com_ui_events_connection_resume' : 'com_ui_integrations_pause')}
                </Button>
              )
            }
          />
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
            onConfirm={() =>
              onRemove(() => {
                setRemoving(false);
                setOpen(false);
              })
            }
          />
        </OGDialog>
      )}
    </li>
  );
}

/** Disconnect for a GitHub account connected by token, for its owner or whoever manages events. */
export function Disconnect({
  connection,
  canManage,
}: {
  connection: AdminConnection;
  canManage: boolean;
}) {
  const localize = useLocalize();
  const { remove } = useEventTokenMutations();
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
        onConfirm={() => remove.mutate(connection.id, { onSuccess: () => setConfirming(false) })}
      />
    </>
  );
}
