import { useCallback, useMemo, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { Ellipsis, Pause, Pencil, Play, ShieldCheck, Trash, Zap } from 'lucide-react';
import { Button, DropdownPopup, TooltipAnchor, useToastContext } from '@librechat/client';
import type { MenuItemProps } from '@librechat/client';
import type { ButtonHTMLAttributes } from 'react';
import type { AutomationItem } from './items';
import {
  scheduleMCPErrorMessage,
  scheduleRunErrorMessage,
} from '~/components/SidePanel/Schedules/errors';
import { useRunScheduleNowMutation, useUpdateScheduleMutation } from '~/data-provider';
import { eventErrorMessage } from '~/components/SidePanel/Agents/Events/labels';
import EventGrant from '~/components/SidePanel/Agents/Events/EventGrant';
import { useEventSubscriptionMutations } from '~/data-provider/Events';
import { useLiveAnnouncer } from '~/Providers';
import DeleteDialog from './DeleteDialog';
import { useLocalize } from '~/hooks';

/** What an entry of the list needs, whether it is shown as a row or as a card. */
export interface EntryProps {
  item: AutomationItem;
  agentName: string;
  canWrite: boolean;
  canDelete: boolean;
  onOpen: () => void;
  onDeleted: () => void;
  onError: (message: string | null) => void;
  /** Called with a server the owner acts on from here. */
  onActed: (server: string) => void;
}

/**
 * What can be done with a schedule or event trigger from the list, the same for a row and a card.
 * A card always shows the button, and beside it Tool access for a trigger that needs attention.
 */
export default function Menu({
  item,
  card = false,
  canWrite,
  canDelete,
  onOpen,
  onDeleted,
  onError,
}: Omit<EntryProps, 'agentName' | 'onActed'> & { card?: boolean }) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { announcePolite, announceAssertive } = useLiveAnnouncer();
  const [menuOpen, setMenuOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [grantOpen, setGrantOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  const grantItemRef = useRef<HTMLButtonElement | null>(null);
  const grantTriggerRef = useRef<HTMLButtonElement | null>(null);
  const deleteItemRef = useRef<HTMLButtonElement | null>(null);

  const updateSchedule = useUpdateScheduleMutation();
  const runSchedule = useRunScheduleNowMutation();
  const { update: updateSubscription } = useEventSubscriptionMutations(item.agentId);

  const toggling = updateSchedule.isLoading || updateSubscription.isLoading;
  const running = runSchedule.isLoading;

  const toggle = useCallback(() => {
    if (!canWrite || toggling) {
      return;
    }
    onError(null);
    const nextEnabled = !item.enabled;
    const onSuccess = () => {
      announcePolite({
        message: localize(
          nextEnabled ? 'com_ui_automations_turned_on' : 'com_ui_automations_turned_off',
          { 0: item.name },
        ),
      });
    };

    if (item.kind === 'schedule') {
      updateSchedule.mutate(
        { id: item.id, payload: { enabled: nextEnabled } },
        {
          onSuccess,
          onError: (error) => {
            const status = (error as { response?: { status?: number } } | undefined)?.response
              ?.status;
            const blockedEnable = status === 400 && nextEnabled;
            const message =
              scheduleMCPErrorMessage(error, localize) ??
              localize(blockedEnable ? 'com_ui_schedule_enable_blocked' : 'com_ui_error');
            onError(message);
            announceAssertive({ message });
          },
        },
      );
      return;
    }

    if (item.subscription == null) {
      return;
    }
    updateSubscription.mutate(
      {
        id: item.id,
        agentId: item.agentId,
        payload: { enabled: nextEnabled, expectedRevision: item.subscription.revision },
      },
      {
        onSuccess,
        onError: (error) => {
          const message = eventErrorMessage(error, localize);
          onError(message);
          announceAssertive({ message });
        },
      },
    );
  }, [
    canWrite,
    toggling,
    item,
    updateSchedule,
    updateSubscription,
    localize,
    announcePolite,
    announceAssertive,
    onError,
  ]);

  const runNow = useCallback(() => {
    if (!canWrite || running || item.kind !== 'schedule') {
      return;
    }
    onError(null);
    runSchedule.mutate(item.id, {
      onSuccess: () => {
        const message = localize('com_ui_schedule_run_now_started');
        showToast({ message, status: 'success' });
        announcePolite({ message });
      },
      onError: (error) => {
        const message = scheduleRunErrorMessage(error, localize);
        onError(message);
        announceAssertive({ message });
      },
    });
  }, [
    canWrite,
    running,
    item.id,
    item.kind,
    runSchedule,
    localize,
    showToast,
    announcePolite,
    announceAssertive,
    onError,
  ]);

  const openGrant = useCallback((trigger: HTMLButtonElement | null) => {
    grantTriggerRef.current = trigger;
    setGrantOpen(true);
  }, []);

  const menuItems = useMemo<MenuItemProps[]>(() => {
    const entries: MenuItemProps[] = [];
    if (canWrite) {
      entries.push({
        id: `automation-edit-${item.id}`,
        label: localize('com_ui_edit'),
        icon: <Pencil aria-hidden="true" />,
        onClick: onOpen,
      });
    }
    if (canWrite && item.finished !== true && !item.subscription?.connectionRemoved) {
      entries.push({
        id: `automation-toggle-${item.id}`,
        label: localize(
          item.enabled ? 'com_ui_automations_turn_off' : 'com_ui_automations_turn_on',
        ),
        icon: item.enabled ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />,
        disabled: toggling,
        onClick: toggle,
      });
    }
    if (item.kind === 'event' && item.subscription != null) {
      entries.push({
        id: `automation-grant-${item.id}`,
        label: localize('com_ui_events_grant_title'),
        icon: <ShieldCheck aria-hidden="true" />,
        ariaHasPopup: 'dialog',
        hideOnClick: false,
        ref: grantItemRef,
        render: (props: ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
        onClick: () => openGrant(grantItemRef.current),
      });
    }
    if (canWrite && item.kind === 'schedule') {
      entries.push({
        id: `automation-run-${item.id}`,
        label: localize('com_ui_schedule_run_now'),
        icon: <Zap aria-hidden="true" />,
        /* The due run is about to start or be skipped; another would come on top of it. */
        disabled: running || item.schedule?.mcpWait != null,
        onClick: runNow,
      });
    }
    if (canDelete) {
      entries.push({
        id: `automation-delete-${item.id}`,
        label: localize('com_ui_delete'),
        icon: <Trash className="text-text-primary" aria-hidden="true" />,
        ariaHasPopup: 'dialog',
        hideOnClick: false,
        ref: deleteItemRef,
        render: (props: ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
        onClick: () => setDeleting(true),
      });
    }
    return entries;
  }, [
    item.id,
    item.enabled,
    item.kind,
    item.finished,
    item.subscription,
    canWrite,
    canDelete,
    toggling,
    running,
    item.schedule?.mcpWait,
    localize,
    onOpen,
    toggle,
    runNow,
    openGrant,
  ]);

  /** Given access, a trigger may stop needing attention, and the button that opened this goes. */
  const closeGrant = () => {
    if (grantTriggerRef.current?.isConnected !== true) {
      grantTriggerRef.current = menuButtonRef.current;
    }
    setGrantOpen(false);
  };

  if (menuItems.length === 0) {
    return null;
  }

  return (
    <>
      {card && item.subscription != null && item.attention != null && (
        <TooltipAnchor
          description={localize('com_ui_events_grant_title')}
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-button-sm"
              aria-label={`${localize('com_ui_events_grant_title')}: ${item.name}`}
              onClick={(event) => openGrant(event.currentTarget)}
            >
              <ShieldCheck className="size-4" aria-hidden="true" />
            </Button>
          }
        />
      )}
      <span className="shrink-0">
        <DropdownPopup
          portal={true}
          focusLoop={true}
          unmountOnHide={true}
          menuId={`automation-row-menu-${item.kind}-${item.id}`}
          isOpen={menuOpen}
          setIsOpen={setMenuOpen}
          items={menuItems}
          trigger={
            <TooltipAnchor
              description={localize('com_ui_more_options')}
              render={
                <Ariakit.MenuButton
                  ref={menuButtonRef}
                  aria-label={`${localize('com_ui_more_options')}: ${item.name}`}
                  aria-busy={toggling || running}
                  data-open={menuOpen ? '' : undefined}
                  render={
                    <Button
                      type="button"
                      variant={card ? 'ghost' : 'row-action-reveal'}
                      size={card ? 'icon-button-sm' : 'icon-xs'}
                    />
                  }
                >
                  <Ellipsis className="size-4" aria-hidden="true" />
                </Ariakit.MenuButton>
              }
            />
          }
        />
      </span>
      <DeleteDialog
        open={deleting}
        kind={item.kind}
        id={item.id}
        name={item.name}
        agentId={item.agentId}
        followed={item.subscription?.madeBy === 'agent'}
        triggerRef={deleteItemRef}
        onOpenChange={setDeleting}
        onDeleted={() => {
          setMenuOpen(false);
          onDeleted();
        }}
      />
      {grantOpen && item.subscription != null && (
        <EventGrant
          canConfirm={canWrite}
          subscription={item.subscription}
          workspaces={item.codeWorkspaces === true}
          name={item.name}
          onOpenChange={(open) => !open && closeGrant()}
          triggerRef={grantTriggerRef}
        />
      )}
    </>
  );
}
