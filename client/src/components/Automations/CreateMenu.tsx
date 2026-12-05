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

interface CreateMenuProps {
  canSchedule: boolean;
  atScheduleLimit: boolean;
  canEvents: boolean;
  canSetup: boolean;
  connections: readonly ConnectionChoice[];
  labeled?: boolean;
  triggerRef?: RefObject<HTMLButtonElement>;
  onPick: (trigger: CreateTrigger) => void;
  onConnect: (provider: ConnectionProvider) => void;
}

/**
 * Create menu for Automations: offers Schedule and each event provider.
 * Unconnected providers stay visible with a Connect action when the viewer can reach Connections.
 */
export default function CreateMenu({
  canSchedule,
  atScheduleLimit,
  canEvents,
  canSetup,
  connections,
  labeled = false,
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
        id: 'automation-create-schedule',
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
    if (canEvents) {
      for (const provider of EVENT_PROVIDERS) {
        const connected = connectedProviders.has(provider);
        if (!connected && !canSetup) {
          continue;
        }
        const providerName = localize(sourceLabels[provider]);
        entries.push({
          id: `automation-create-${provider}`,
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
    }
    return entries;
  }, [
    canSchedule,
    atScheduleLimit,
    canEvents,
    canSetup,
    connectedProviders,
    localize,
    onPick,
    onConnect,
  ]);

  if (items.length === 0) {
    return null;
  }

  const label = localize('com_ui_automations_new');
  const button = (
    <Ariakit.MenuButton
      ref={triggerRef}
      data-testid="automations-create-menu"
      aria-label={label}
      render={
        labeled ? (
          <Button type="button" variant="outline" size="sm" />
        ) : (
          <Button type="button" variant="ghost" size="icon-button-sm" />
        )
      }
    >
      <Plus className="size-4" aria-hidden="true" />
      {labeled && <span>{label}</span>}
    </Ariakit.MenuButton>
  );

  return (
    <DropdownPopup
      portal={true}
      focusLoop={true}
      unmountOnHide={true}
      menuId="automations-create-menu"
      isOpen={open}
      setIsOpen={setOpen}
      items={items}
      trigger={labeled ? button : <TooltipAnchor description={label} render={button} />}
    />
  );
}
