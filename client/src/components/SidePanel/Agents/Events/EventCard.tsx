import { useRef, useState, useMemo } from 'react';
import * as Ariakit from '@ariakit/react';
import { useTranslation } from 'react-i18next';
import { Ellipsis, FlaskConical, History, Pencil, ShieldCheck, Trash } from 'lucide-react';
import {
  Label,
  Button,
  Switch,
  OGDialog,
  DropdownPopup,
  OGDialogTemplate,
} from '@librechat/client';
import type {
  SubscriptionActors,
  ConnectionChoice,
  AgentEventType,
  Subscription,
} from 'librechat-data-provider';
import type { MutableRefObject } from 'react';
import type { Step } from './steps';
import {
  CHAT_RUNS,
  eventErrorLabel,
  reasonLabels,
  replyLabel,
  actorLabels,
  eventLabels,
  runLabels,
} from './labels';
import { useEventGrant, useEventRuns, useEventSubscriptionMutations } from '~/data-provider/Events';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import { getMessageTimestamp, rowActionClasses } from '~/utils';
import { ConnectionLabel } from '~/components/Events/Provider';
import { useClockFormat, useLocalize } from '~/hooks';
import EventDialog from './EventDialog';
import ActivityDialog from './Activity';
import EventGrant from './EventGrant';
import { summarize } from './steps';
import Pipeline from './Pipeline';
import TestDialog from './Test';

/** One subscription: what it listens for, whether it is on, and what its runs may use. */
export default function EventCard({
  agentId,
  subscription,
  connections,
  canWrite,
  decided,
  placeholders,
}: {
  agentId: string;
  subscription: Subscription;
  connections: ConnectionChoice[];
  /** Whether the viewer may edit it, turn it on or off, and allow tools; deleting needs none. */
  canWrite: boolean;
  /** The actor rules this deployment can hold an event to; every rule where it does not say. */
  decided?: readonly SubscriptionActors[];
  /** Whether the server fills in `{{field}}` placeholders in the instructions. */
  placeholders?: boolean;
}) {
  const localize = useLocalize();
  const { update, remove } = useEventSubscriptionMutations(agentId);
  const grant = useEventGrant(subscription.id);
  const [menuOpen, setMenuOpen] = useState(false);
  const [dialog, setDialog] = useState<'edit' | 'grant' | 'delete' | 'activity' | 'test' | null>(
    null,
  );
  /** The step the edit dialog opens on, when a chip opened it. */
  const [section, setSection] = useState<Step | undefined>();
  const activityRef = useRef<HTMLButtonElement | null>(null);
  const testRef = useRef<HTMLButtonElement | null>(null);
  const editRef = useRef<HTMLButtonElement | null>(null);
  const grantRef = useRef<HTMLButtonElement | null>(null);
  const deleteRef = useRef<HTMLButtonElement | null>(null);

  const connection = connections.find((choice) => choice.id === subscription.connection);
  const name = subscription.events
    .map((type) => (type in eventLabels ? localize(eventLabels[type as AgentEventType]) : type))
    .join(', ');
  const failure = [update, remove].find((mutation) => mutation.isError)?.error;
  // A rule the deployment cannot decide lets no event through, so the card says it stands idle.
  const undecided = decided != null && !decided.includes(subscription.actors);
  const steps = summarize(subscription, connection, grant.data?.state, undecided);
  /**
   * The chip a dialog was opened from, for focus to return to. A dialog opened from the menu
   * returns to the menu's item instead, which stays while the dialog is open.
   */
  const chipRef = useRef<HTMLButtonElement | null>(null);
  const openStep = (step: Step, chip: HTMLButtonElement) => {
    chipRef.current = chip;
    if (step === 'tools') {
      setDialog('grant');
      return;
    }
    setSection(step);
    setDialog('edit');
  };
  const fromChip = chipRef.current != null;

  const items = useMemo(
    () => [
      {
        label: localize('com_ui_events_activity'),
        onClick: () => setDialog('activity'),
        icon: <History className="icon-sm text-text-primary me-2" aria-hidden="true" />,
        ariaHasPopup: 'dialog' as const,
        hideOnClick: false,
        ref: activityRef,
        render: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
      },
      {
        label: localize('com_ui_events_test'),
        onClick: () => setDialog('test'),
        icon: <FlaskConical className="icon-sm text-text-primary me-2" aria-hidden="true" />,
        ariaHasPopup: 'dialog' as const,
        hideOnClick: false,
        ref: testRef,
        render: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
      },
      {
        label: localize('com_ui_events_grant_title'),
        onClick: () => {
          chipRef.current = null;
          setDialog('grant');
        },
        icon: <ShieldCheck className="icon-sm text-text-primary me-2" aria-hidden="true" />,
        ariaHasPopup: 'dialog' as const,
        hideOnClick: false,
        ref: grantRef,
        render: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
      },
      ...(canWrite
        ? [
            {
              label: localize('com_ui_edit'),
              onClick: () => {
                chipRef.current = null;
                setDialog('edit');
              },
              icon: <Pencil className="icon-sm text-text-primary me-2" aria-hidden="true" />,
              ariaHasPopup: 'dialog' as const,
              hideOnClick: false,
              ref: editRef,
              render: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
                <button {...props} />
              ),
            },
          ]
        : []),
      {
        label: localize('com_ui_delete'),
        onClick: () => setDialog('delete'),
        icon: <Trash className="icon-sm text-text-primary me-2" aria-hidden="true" />,
        ariaHasPopup: 'dialog' as const,
        hideOnClick: false,
        ref: deleteRef,
        render: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
      },
    ],
    [localize, canWrite],
  );

  return (
    <li
      data-testid="event-card"
      data-subscription={subscription.id}
      tabIndex={-1}
      className="group hover:bg-surface-secondary focus:ring-focus-subtle rounded-lg px-2 py-1.5 outline-hidden focus:ring-2"
    >
      <div className="flex items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="text-text-primary truncate text-sm font-medium" title={name}>
            {name}
          </span>
        </div>
        <Switch
          checked={subscription.enabled}
          disabled={!canWrite || update.isLoading}
          aria-label={`${localize('com_ui_events_enabled')}: ${name}`}
          onCheckedChange={(enabled) =>
            update.mutate({
              id: subscription.id,
              payload: { enabled, expectedRevision: subscription.revision },
            })
          }
        />
        <DropdownPopup
          portal={true}
          menuId={`event-menu-${subscription.id}`}
          focusLoop={true}
          className="z-[125]"
          unmountOnHide={true}
          isOpen={menuOpen}
          setIsOpen={setMenuOpen}
          trigger={
            <Ariakit.MenuButton
              aria-label={`${localize('com_ui_events_options')}: ${name}`}
              className={rowActionClasses({ open: menuOpen })}
            >
              <Ellipsis className="size-4" aria-hidden={true} />
            </Ariakit.MenuButton>
          }
          items={items}
        />
      </div>
      <Pipeline
        name={name}
        steps={steps}
        source={<ConnectionLabel connection={connection} />}
        // Every step but the tools one opens the dialog that edits it, which needs write access.
        onStep={canWrite ? openStep : undefined}
      />
      {undecided && (
        <p data-testid="event-actors-undecided" className="text-text-secondary mt-1 text-xs">
          {localize('com_ui_events_actors_undecided', {
            0: localize(actorLabels[subscription.actors]),
          })}
        </p>
      )}
      <LastRun id={subscription.id} />
      {subscription.suspended != null && (
        <p className="text-text-secondary mt-1 text-xs">
          {localize('com_ui_events_suspended_failures', {
            0: subscription.suspended.failures,
          })}
        </p>
      )}
      {failure != null && (
        <p role="alert" className="text-text-destructive mt-1 text-xs">
          {localize(eventErrorLabel(failure))}
        </p>
      )}
      {dialog === 'edit' && (
        <EventDialog
          agentId={agentId}
          subscription={subscription}
          connections={connections}
          decided={decided}
          placeholders={placeholders}
          section={section}
          onOpenChange={(open) => {
            if (open) return;
            setDialog(null);
            setSection(undefined);
          }}
          triggerRef={fromChip ? chipRef : editRef}
        />
      )}
      {dialog === 'grant' && (
        <EventGrant
          canConfirm={canWrite}
          subscription={subscription}
          workspaces={connection?.shape?.codeWorkspaces === true}
          name={name}
          onOpenChange={(open) => !open && setDialog(null)}
          triggerRef={fromChip ? chipRef : grantRef}
        />
      )}
      <ActivityDialog
        id={subscription.id}
        open={dialog === 'activity'}
        onOpenChange={(open) => !open && setDialog(null)}
        triggerRef={activityRef}
      />
      <TestDialog
        subscription={subscription}
        open={dialog === 'test'}
        onOpenChange={(open) => !open && setDialog(null)}
        triggerRef={testRef}
      />
      <DeleteEvent
        open={dialog === 'delete'}
        name={name}
        onOpenChange={(open) => !open && setDialog(null)}
        onConfirm={() => remove.mutate(subscription.id, { onSuccess: () => setDialog(null) })}
        triggerRef={deleteRef}
      />
    </li>
  );
}

/**
 * What the latest event did for a subscription: started a run, waits for the owner, was
 * skipped, or was refused before a run began, with when and, where the server kept one, why.
 * A run that began leads to its conversation.
 */
function LastRun({ id }: { id: string }) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const hour12 = useClockFormat();
  const runs = useEventRuns(id);
  const line = 'text-text-secondary mt-1 text-xs';
  if (runs.isLoading) {
    return (
      <p role="status" className={line}>
        {localize('com_ui_events_run_loading')}
      </p>
    );
  }
  if (runs.isError) {
    // Announced like the card's other failures, with a way to read the runs again.
    return (
      <p role="alert" className="text-text-destructive mt-1 flex items-center gap-2 text-xs">
        <span>{localize('com_ui_events_run_load_error')}</span>
        <Button
          type="button"
          variant="link"
          size="xs"
          disabled={runs.isFetching}
          onClick={() => void runs.refetch()}
        >
          {localize('com_ui_retry')}
        </Button>
      </p>
    );
  }
  const run = runs.data?.[0];
  if (!run) {
    return <p className={line}>{localize('com_ui_events_run_none')}</p>;
  }
  const reason = run.reason != null ? reasonLabels[run.reason] : undefined;
  // The short form a schedule card shows a run's time in, so the line fits the side panel;
  // the full date and time are in the title.
  const fired = getMessageTimestamp(run.firedAt, i18n.language, hour12);
  const status = localize(runLabels[run.status]);
  const conversation = CHAT_RUNS.has(run.status) ? run.conversationId : undefined;
  // Laid out as the Schedules card lays out a title and its trailing state: the time keeps
  // its own width and never breaks inside its phrase, and the status gives way by truncating,
  // with all of it in its title. The line holds for any status, time or panel width.
  return (
    <div data-testid="event-last-run" className={line}>
      <p className="flex items-baseline gap-1.5">
        {conversation ? (
          <GuardedLink
            to={`/c/${encodeURIComponent(conversation)}`}
            title={status}
            aria-label={`${status}: ${localize('com_ui_events_run_open')}`}
            className="text-text-primary focus-visible:ring-text-primary min-w-0 flex-1 truncate rounded-sm font-medium hover:underline focus-visible:ring-2 focus-visible:outline-hidden"
          >
            {status}
          </GuardedLink>
        ) : (
          <span className="text-text-primary min-w-0 flex-1 truncate font-medium" title={status}>
            {status}
          </span>
        )}
        {fired != null && (
          <time dateTime={fired.iso} title={fired.absolute} className="shrink-0 whitespace-nowrap">
            {fired.relative}
          </time>
        )}
      </p>
      {reason != null && <p>{localize(reason)}</p>}
      {run.reply != null && <p data-testid="event-last-reply">{localize(replyLabel(run.reply))}</p>}
    </div>
  );
}

function DeleteEvent({
  open,
  name,
  onOpenChange,
  onConfirm,
  triggerRef,
}: {
  open: boolean;
  name: string;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  triggerRef: MutableRefObject<HTMLButtonElement | null>;
}) {
  const localize = useLocalize();
  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        showCloseButton={false}
        title={localize('com_ui_events_delete')}
        className="w-11/12 max-w-lg"
        main={
          <Label className="text-start text-sm font-medium">
            {localize('com_ui_events_delete_confirm', { 0: name })}
          </Label>
        }
        selection={{
          selectHandler: onConfirm,
          selectClasses:
            'bg-surface-destructive text-text-on-status hover:bg-surface-destructive-hover',
          selectText: localize('com_ui_delete'),
        }}
      />
    </OGDialog>
  );
}
