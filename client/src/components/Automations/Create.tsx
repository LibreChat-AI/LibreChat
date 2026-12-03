import { useMemo, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { Clock, Plus } from 'lucide-react';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import {
  cn,
  Button,
  OGDialog,
  DropdownPopup,
  ControlCombobox,
  OGDialogTemplate,
  disabledInkClasses,
} from '@librechat/client';
import type {
  ConnectionChoice,
  ConnectionProvider,
  SubscriptionActors,
} from 'librechat-data-provider';
import { useEventConnections, useAllEventSubscriptions } from '~/data-provider/Events';
import ScheduleDialog from '~/components/SidePanel/Schedules/ScheduleDialog';
import { schedulesEnabled } from '~/components/SidePanel/Schedules/enabled';
import EventDialog from '~/components/SidePanel/Agents/Events/EventDialog';
import { ProviderIcon, sourceLabels } from '~/components/Events/Provider';
import { useGetStartupConfig, useSchedulesQuery } from '~/data-provider';
import { useHasAccess, useLocalize } from '~/hooks';

type Trigger = 'schedule' | ConnectionProvider;

/** The providers the caller can listen to, once each, in the order their connections come. */
export function providersOf(connections: readonly ConnectionChoice[]): ConnectionProvider[] {
  return [...new Set(connections.map((connection) => connection.provider))];
}

/**
 * Starts a new automation: the owner picks what triggers it, then the dialog that makes one of
 * that kind opens. A schedule's dialog picks its own agent; an event subscription is made on an
 * agent, so one is picked first. Only the triggers the caller can use are offered.
 */
export default function Create({
  agents,
  agent,
  compact = false,
  onSchedule,
  allowSchedule = true,
  eventSource,
}: {
  /** The agents an event subscription can be made on, by id and name. */
  agents: { id: string; name: string }[];
  /** Made from one agent's builder: that agent is used, and no agent is asked for. */
  agent?: string;
  /** The side panel's small "Add" button rather than the page's. */
  compact?: boolean;
  /** Where the schedule's page has room, a new schedule opens it instead of the dialog. */
  onSchedule?: () => void;
  /** The host permits schedules to be created here. */
  allowSchedule?: boolean;
  /** Agent Builder's loaded event options. Null means no event creation is available. */
  eventSource?: {
    connections: ConnectionChoice[];
    actors?: readonly SubscriptionActors[];
    placeholders: boolean;
    /** A failed refresh blocks new drafts without removing options from an open draft. */
    ready: boolean;
  } | null;
}) {
  const localize = useLocalize();
  const { data: startupConfig } = useGetStartupConfig();
  const mayUseSchedules = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.USE,
  });
  const mayCreateSchedules = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.CREATE,
  });
  // Creating needs both bits, as the route does; whether the deployment runs schedules is its
  // own switch, since the permissions default to granted.
  const canSchedule =
    allowSchedule &&
    mayUseSchedules &&
    mayCreateSchedules &&
    schedulesEnabled(startupConfig?.interface?.schedules);
  const schedules = useSchedulesQuery({ enabled: canSchedule });
  const maxPerUser = schedules.data?.limits.maxPerUser;
  /** At the owner's limit a new schedule cannot be saved, so it is not offered, as in the panel. */
  const atLimit = maxPerUser !== undefined && (schedules.data?.schedules.length ?? 0) >= maxPerUser;
  const canSubscribe = useHasAccess({
    permissionType: PermissionTypes.AGENT_EVENTS,
    permission: Permissions.CREATE,
  });
  const global = canSubscribe && eventSource === undefined;
  const connections = useEventConnections(global);
  /** What the deployment can hold a subscription to: its actor rules and whether it fills fields. */
  const listed = useAllEventSubscriptions(global);
  const available = eventSource === undefined ? connections.data : eventSource?.connections;
  const [menuOpen, setMenuOpen] = useState(false);
  const [picked, setPicked] = useState<Trigger | null>(null);
  /** The agent picked in the dialog, where none was given. */
  const [pickedAgent, setPickedAgent] = useState('');
  const [agentChosen, setAgentChosen] = useState(false);
  /**
   * The agent an event subscription is made on. A given agent is read from the prop on every
   * render, never copied into state: the host can switch agents while this stays mounted, and
   * a copy would make the next subscription on the agent shown before.
   */
  const agentId = agent ?? pickedAgent;
  const chosen = agent != null || agentChosen;
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const providers = useMemo(
    () => (canSubscribe ? providersOf(available ?? []) : []),
    [canSubscribe, available],
  );
  if (!canSchedule && providers.length === 0) return null;
  const triggers: Trigger[] = [
    ...(canSchedule ? (['schedule'] as const) : []),
    ...(eventSource?.ready === false ? [] : providers),
  ];
  const eventPicked = picked != null && picked !== 'schedule' && providers.includes(picked);

  const close = () => {
    setPicked(null);
    setPickedAgent('');
    setAgentChosen(false);
  };
  const scheduleLabel = localize(
    atLimit ? 'com_ui_automations_schedule_limit' : 'com_ui_automations_trigger_schedule',
  );
  const items = triggers.map((trigger) => ({
    label: trigger === 'schedule' ? scheduleLabel : localize(sourceLabels[trigger]),
    icon:
      trigger === 'schedule' ? (
        <Clock className="icon-sm text-text-primary me-2" aria-hidden="true" />
      ) : (
        <ProviderIcon provider={trigger} className="text-text-primary me-2" />
      ),
    // At the limit the schedule entry stays visible but cannot be chosen, and says why.
    disabled: trigger === 'schedule' && atLimit,
    ariaHasPopup: trigger === 'schedule' && onSchedule ? undefined : ('dialog' as const),
    hideOnClick: false,
    render: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
    onClick: () => {
      setMenuOpen(false);
      if (trigger === 'schedule' && onSchedule) onSchedule();
      else setPicked(trigger);
    },
  }));
  const choices = (available ?? []).filter((choice) => choice.provider === picked);

  return (
    <>
      <DropdownPopup
        portal={true}
        menuId="automations-new"
        focusLoop={true}
        unmountOnHide={true}
        isOpen={menuOpen}
        setIsOpen={setMenuOpen}
        trigger={
          <Ariakit.MenuButton
            // The menu's items unmount once it closes, so a dialog it opened hands focus back
            // to this button, which stays.
            ref={triggerRef}
            data-testid="automations-new"
            disabled={triggers.length === 0}
            accessibleWhenDisabled
            className={cn(
              'aria-disabled:opacity-50',
              disabledInkClasses,
              compact
                ? 'text-text-secondary hover:bg-surface-hover hover:text-text-primary focus-visible:ring-text-primary inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium focus-visible:ring-2 focus-visible:outline-hidden'
                : 'border-border-medium text-text-primary hover:bg-surface-hover focus-visible:ring-text-primary inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-sm font-medium focus-visible:ring-2 focus-visible:outline-hidden',
            )}
          >
            <Plus className={compact ? 'h-3.5 w-3.5' : 'size-4'} aria-hidden="true" />
            {localize('com_ui_automations_new')}
          </Ariakit.MenuButton>
        }
        items={items}
      />
      {picked === 'schedule' && (
        <ScheduleDialog
          open
          onOpenChange={(open) => !open && close()}
          triggerRef={triggerRef}
          agentId={agent}
        />
      )}
      {eventPicked && !chosen && (
        <OGDialog open onOpenChange={(open) => !open && close()} triggerRef={triggerRef}>
          <OGDialogTemplate
            title={localize('com_ui_automations_pick_agent')}
            description={localize('com_ui_automations_pick_agent_note')}
            className="w-11/12 max-w-md"
            main={
              <ControlCombobox
                selectedValue={agentId}
                displayValue={agents.find((agent) => agent.id === agentId)?.name ?? ''}
                selectPlaceholder={localize('com_ui_automations_pick_agent')}
                searchPlaceholder={localize('com_ui_automations_pick_agent')}
                setValue={setPickedAgent}
                items={agents.map((agent) => ({ label: agent.name, value: agent.id }))}
                ariaLabel={localize('com_ui_automations_pick_agent')}
                isCollapsed={false}
                showCarat={true}
                portal={false}
                matchTriggerWidth={true}
                variant="field"
              />
            }
            buttons={
              <Button type="button" disabled={agentId === ''} onClick={() => setAgentChosen(true)}>
                {localize('com_ui_continue')}
              </Button>
            }
          />
        </OGDialog>
      )}
      {eventPicked && chosen && agentId !== '' && (
        <EventDialog
          agentId={agentId}
          connections={choices}
          decided={eventSource === undefined ? listed.data?.actors : eventSource?.actors}
          placeholders={
            (eventSource === undefined ? listed.data?.placeholders : eventSource?.placeholders) ===
            true
          }
          onOpenChange={(open) => !open && close()}
          triggerRef={triggerRef}
        />
      )}
    </>
  );
}
