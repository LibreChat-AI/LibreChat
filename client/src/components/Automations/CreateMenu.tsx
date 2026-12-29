import { cloneElement, useContext, useMemo, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { Clock, Plus, Workflow } from 'lucide-react';
import { Button, DropdownPopup } from '@librechat/client';
import type { ConnectionChoice, ConnectionProvider } from 'librechat-data-provider';
import type { MenuItemProps } from '@librechat/client';
import type { RefObject } from 'react';
import { ProviderIcon, sourceLabels } from '~/components/Events/Provider';
import { CardContext } from '~/components/Workspace/Page/Section';
import CreateButton from '~/components/Workspace/CreateButton';
import { useLocalize } from '~/hooks';

export type CreateTrigger = 'schedule' | ConnectionProvider;

const EVENT_PROVIDERS: readonly ConnectionProvider[] = ['github', 'linear', 'webhook'];

/** The event providers the menu lists: connected ones, and the rest where the viewer can
 *  connect them. Shared with the empty state, which names only what the menu offers. */
export function offeredProviders({
  canEvents,
  canSetup,
  connections,
  hideUnconnected = false,
}: Pick<CreateMenuProps, 'canEvents' | 'canSetup' | 'connections' | 'hideUnconnected'>) {
  if (!canEvents) {
    return [];
  }
  return EVENT_PROVIDERS.filter(
    (provider) =>
      connections.some((choice) => choice.provider === provider) || (!hideUnconnected && canSetup),
  );
}

interface CreateMenuProps {
  canSchedule: boolean;
  atScheduleLimit: boolean;
  canEvents: boolean;
  canSetup: boolean;
  connections: readonly ConnectionChoice[];
  /** Compact `section-add` style used inside Agent Builder's Automations section. */
  compact?: boolean;
  /** Optional menuId override when mounted alongside another CreateMenu. */
  menuId?: string;
  /** Optional test id override (defaults to `automations-create-menu`). */
  testId?: string;
  /** Hide unconnected providers when the caller only offers direct creation (e.g. Agent Builder). */
  hideUnconnected?: boolean;
  /** Why no event can start a run, said where an event trigger would otherwise be offered. */
  eventsNotice?: string;
  triggerRef?: RefObject<HTMLButtonElement>;
  onPick: (trigger: CreateTrigger) => void;
  onConnect: (provider: ConnectionProvider) => void;
}

/**
 * Create menu for Automations: offers Schedule and each event provider.
 * Unconnected providers stay visible with a Connect action when the viewer can reach Connections,
 * unless `hideUnconnected` is set.
 */
export default function CreateMenu({
  canSchedule,
  atScheduleLimit,
  canEvents,
  canSetup,
  connections,
  compact = false,
  menuId = 'automations-create-menu',
  testId = 'automations-create-menu',
  hideUnconnected = false,
  eventsNotice,
  triggerRef,
  onPick,
  onConnect,
}: CreateMenuProps) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  /** In a card the button's text ends where the card's fields do. */
  const card = useContext(CardContext);

  const connectedProviders = useMemo(
    () => new Set(connections.map((choice) => choice.provider)),
    [connections],
  );

  const items = useMemo<MenuItemProps[]>(() => {
    const entries: MenuItemProps[] = [];
    if (canSchedule) {
      entries.push({
        id: `${menuId}-schedule`,
        label: localize(
          atScheduleLimit
            ? 'com_ui_automations_schedule_limit'
            : 'com_ui_automations_trigger_schedule',
        ),
        icon: <Clock aria-hidden="true" />,
        disabled: atScheduleLimit,
        onClick: () => onPick('schedule'),
      });
    }
    for (const provider of offeredProviders({
      canEvents,
      canSetup,
      connections,
      hideUnconnected,
    })) {
      const connected = connectedProviders.has(provider);
      const providerName = localize(sourceLabels[provider]);
      entries.push({
        id: `${menuId}-${provider}`,
        label: connected
          ? providerName
          : localize('com_ui_automations_connect_provider', { 0: providerName }),
        icon: <ProviderIcon provider={provider} />,
        onClick: () => {
          if (connected) {
            onPick(provider);
          } else {
            onConnect(provider);
          }
        },
      });
    }
    if (eventsNotice != null) {
      entries.push({
        id: `${menuId}-events-notice`,
        label: eventsNotice,
        icon: <Workflow aria-hidden="true" />,
        disabled: true,
        className: 'text-text-secondary max-w-72 text-xs whitespace-normal hover:bg-transparent',
      });
    }
    return entries;
  }, [
    menuId,
    canSchedule,
    atScheduleLimit,
    canEvents,
    canSetup,
    connections,
    hideUnconnected,
    eventsNotice,
    connectedProviders,
    localize,
    onPick,
    onConnect,
  ]);

  if (items.length === 0) {
    return null;
  }

  const label = localize('com_ui_automations_new');
  const trigger = compact ? (
    <Button
      type="button"
      variant="section-add"
      size="xs"
      className={card ? '-me-2.5' : undefined}
      aria-label={label}
    >
      <Plus className="size-3.5" aria-hidden="true" />
      <span>{localize('com_ui_add')}</span>
    </Button>
  ) : (
    <CreateButton label={label} />
  );

  /** With one thing to create there is nothing to pick from, so the button creates it. */
  const [only] = items;
  if (items.length === 1 && only.disabled !== true && only.onClick != null) {
    return cloneElement(trigger, {
      ref: triggerRef,
      'data-testid': testId,
      onClick: only.onClick,
    });
  }

  return (
    <DropdownPopup
      portal={true}
      focusLoop={true}
      unmountOnHide={true}
      menuId={menuId}
      isOpen={open}
      setIsOpen={setOpen}
      items={items}
      trigger={<Ariakit.MenuButton ref={triggerRef} data-testid={testId} render={trigger} />}
    />
  );
}
