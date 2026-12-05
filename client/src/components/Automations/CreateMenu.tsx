import { useMemo, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { Clock, Plus } from 'lucide-react';
import { Button, DropdownPopup, TooltipAnchor } from '@librechat/client';
import type { ConnectionChoice, ConnectionProvider } from 'librechat-data-provider';
import type { ButtonHTMLAttributes, RefObject } from 'react';
import type { MenuItemProps } from '@librechat/client';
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
  onPick: (trigger: CreateTrigger, itemEl: HTMLButtonElement | null) => void;
  onConnect: (provider: ConnectionProvider) => void;
}

/**
 * Create menu for Automations: offers Schedule and each event provider.
 * Unconnected providers stay visible with a Connect action when the viewer can reach Connections.
 * Connected event providers preserve the Share/Export dialog-item contract because they open a dialog.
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
  const githubRef = useRef<HTMLButtonElement | null>(null);
  const linearRef = useRef<HTMLButtonElement | null>(null);
  const webhookRef = useRef<HTMLButtonElement | null>(null);

  const connectedProviders = useMemo(
    () => new Set(connections.map((choice) => choice.provider)),
    [connections],
  );

  const items = useMemo<MenuItemProps[]>(() => {
    const providerRefs: Record<ConnectionProvider, RefObject<HTMLButtonElement | null>> = {
      github: githubRef,
      linear: linearRef,
      webhook: webhookRef,
    };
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
        onClick: () => onPick('schedule', null),
      });
    }
    if (canEvents) {
      for (const provider of EVENT_PROVIDERS) {
        const connected = connectedProviders.has(provider);
        if (!connected && !canSetup) {
          continue;
        }
        const providerName = localize(sourceLabels[provider]);
        const itemRef = providerRefs[provider];
        entries.push({
          id: `automation-create-${provider}`,
          label: connected
            ? providerName
            : localize('com_ui_automations_connect_provider', { 0: providerName }),
          icon: <ProviderIcon provider={provider} />,
          ...(connected
            ? {
                ariaHasPopup: 'dialog' as const,
                hideOnClick: false,
                ref: itemRef,
                render: (props: ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
              }
            : {}),
          onClick: () => {
            if (connected) {
              onPick(provider, itemRef.current);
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
