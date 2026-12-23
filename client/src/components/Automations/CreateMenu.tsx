import { useMemo, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { Clock, Plus } from 'lucide-react';
import { Button, DropdownPopup, TooltipAnchor } from '@librechat/client';
import type { ConnectionChoice, ConnectionProvider } from 'librechat-data-provider';
import type { MenuItemProps } from '@librechat/client';
import type { RefObject } from 'react';
import { ProviderIcon, sourceLabels } from '~/components/Events/Provider';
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
  labeled?: boolean;
  /** Compact `section-add` style used inside Agent Builder's Automations section. */
  compact?: boolean;
  /** Optional menuId override when mounted alongside another CreateMenu. */
  menuId?: string;
  /** Optional test id override (defaults to `automations-create-menu`). */
  testId?: string;
  /** Hide unconnected providers when the caller only offers direct creation (e.g. Agent Builder). */
  hideUnconnected?: boolean;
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
  labeled = false,
  compact = false,
  menuId = 'automations-create-menu',
  testId = 'automations-create-menu',
  hideUnconnected = false,
  triggerRef,
  onPick,
  onConnect,
}: CreateMenuProps) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);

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
    return entries;
  }, [
    menuId,
    canSchedule,
    atScheduleLimit,
    canEvents,
    canSetup,
    connections,
    hideUnconnected,
    connectedProviders,
    localize,
    onPick,
    onConnect,
  ]);

  if (items.length === 0) {
    return null;
  }

  const label = localize('com_ui_automations_new');
  let triggerRender: React.ReactElement;
  if (compact) {
    triggerRender = <Button type="button" variant="section-add" size="xs" />;
  } else if (labeled) {
    triggerRender = <Button type="button" variant="outline" size="sm" />;
  } else {
    triggerRender = <Button type="button" variant="ghost" size="icon-button-sm" />;
  }

  const button = (
    <Ariakit.MenuButton
      ref={triggerRef}
      data-testid={testId}
      aria-label={label}
      render={triggerRender}
    >
      <Plus className={compact ? 'size-3.5' : 'size-4'} aria-hidden="true" />
      {(labeled || compact) && <span>{compact ? localize('com_ui_add') : label}</span>}
    </Ariakit.MenuButton>
  );

  return (
    <DropdownPopup
      portal={true}
      focusLoop={true}
      unmountOnHide={true}
      menuId={menuId}
      isOpen={open}
      setIsOpen={setOpen}
      items={items}
      trigger={labeled || compact ? button : <TooltipAnchor description={label} render={button} />}
    />
  );
}
