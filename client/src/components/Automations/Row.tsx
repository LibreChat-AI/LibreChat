import { useCallback, useId, useMemo, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { Clock, Ellipsis, Pause, Pencil, Play, ShieldCheck, Trash, Zap } from 'lucide-react';
import { Button, Chip, DropdownPopup, TooltipAnchor, useToastContext } from '@librechat/client';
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
import { statusDot } from '~/components/SidePanel/Agents/ChannelStatus';
import { useEventSubscriptionMutations } from '~/data-provider/Events';
import { ProviderIcon } from '~/components/Events/Provider';
import { useLiveAnnouncer } from '~/Providers';
import DeleteDialog from './DeleteDialog';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import Fix from './Fix';

interface RowProps {
  /** `div` inside a list that draws the list items itself. */
  as?: 'li' | 'div';
  item: AutomationItem;
  agentName: string;
  canWrite: boolean;
  canDelete: boolean;
  onOpen: (opener: HTMLButtonElement | null) => void;
  onDeleted: () => void;
  onError: (message: string | null) => void;
  /** Called with a server the owner acts on from here. */
  onActed: (server: string) => void;
}

/** Reserve the menu button's space so the status stays put on hover and focus. */
export default function Row({
  as: Root = 'li',
  item,
  agentName,
  canWrite,
  canDelete,
  onOpen,
  onDeleted,
  onError,
  onActed,
}: RowProps) {
  const localize = useLocalize();
  const statusId = useId();
  const { showToast } = useToastContext();
  const { announcePolite, announceAssertive } = useLiveAnnouncer();
  const [menuOpen, setMenuOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [grantOpen, setGrantOpen] = useState(false);
  const rowButtonRef = useRef<HTMLButtonElement | null>(null);
  const grantItemRef = useRef<HTMLButtonElement | null>(null);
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

  const menuItems = useMemo<MenuItemProps[]>(() => {
    const entries: MenuItemProps[] = [];
    if (canWrite) {
      entries.push({
        id: `automation-edit-${item.id}`,
        label: localize('com_ui_edit'),
        icon: <Pencil aria-hidden="true" />,
        onClick: () => onOpen(rowButtonRef.current),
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
        onClick: () => setGrantOpen(true),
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
  ]);

  const state = localize(
    item.enabled ? 'com_ui_automations_state_on' : 'com_ui_automations_state_off',
  );
  const scheduled = item.kind === 'schedule';
  const renderStatus = () => {
    if (item.note != null) return null;
    if (item.attention != null) {
      return <Chip tone={item.attention.tone}>{item.attention.label}</Chip>;
    }
    if (scheduled && !item.next) {
      return null;
    }
    return <span className="text-text-tertiary tabular-nums">{item.next ?? state}</span>;
  };

  const hasMenu = menuItems.length > 0;

  return (
    <Root
      data-testid="automation-row"
      data-automation-id={item.id}
      data-automation-kind={item.kind}
      className={cn(
        'group hover:bg-surface-hover focus-within:bg-surface-hover relative flex items-center rounded-lg',
        menuOpen && 'bg-surface-hover',
      )}
    >
      <Button
        ref={rowButtonRef}
        type="button"
        variant="row-content"
        aria-describedby={statusId}
        className="min-w-0 flex-1"
        onClick={() => onOpen(rowButtonRef.current)}
      >
        <span className="flex min-w-0 flex-1 items-center gap-3 py-2">
          <span
            aria-hidden="true"
            className="bg-surface-tertiary text-text-primary relative flex size-8 shrink-0 items-center justify-center rounded-lg"
          >
            {scheduled ? (
              <>
                <Clock className="size-4" aria-hidden="true" />
                <TooltipAnchor
                  description={state}
                  focusable={false}
                  render={<span className={statusDot(item.enabled ? 'active' : 'disabled')} />}
                />
              </>
            ) : (
              <ProviderIcon provider={item.provider ?? 'webhook'} className="size-4" />
            )}
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span
              dir="auto"
              className={cn(
                'truncate text-sm font-medium',
                item.enabled ? 'text-text-primary' : 'text-text-secondary',
              )}
            >
              {item.name}
            </span>
            <span
              dir="auto"
              className={cn(
                'truncate text-xs font-normal',
                item.note != null && item.attention != null && item.missing?.back !== true
                  ? 'text-text-warning'
                  : 'text-text-secondary',
              )}
            >
              {item.note ?? [item.when, agentName].filter(Boolean).join(' · ')}
            </span>
          </span>
        </span>
      </Button>
      <span className="me-2 flex max-w-40 shrink-0 items-center gap-1">
        <span id={statusId} className="truncate text-xs">
          {scheduled && item.finished !== true && <span className="sr-only">{state} </span>}
          {renderStatus()}
        </span>
        {canWrite && item.schedule != null && item.missing?.step != null && (
          <Fix
            schedule={item.schedule}
            missing={item.missing}
            step={item.missing.step}
            onActed={onActed}
          />
        )}
        {hasMenu && (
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
                      aria-label={`${localize('com_ui_more_options')}: ${item.name}`}
                      aria-busy={toggling || running}
                      data-open={menuOpen ? '' : undefined}
                      render={<Button type="button" variant="row-action-reveal" size="icon-xs" />}
                    >
                      <Ellipsis className="size-4" aria-hidden="true" />
                    </Ariakit.MenuButton>
                  }
                />
              }
            />
          </span>
        )}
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
          onOpenChange={(open) => !open && setGrantOpen(false)}
          triggerRef={grantItemRef}
        />
      )}
    </Root>
  );
}
