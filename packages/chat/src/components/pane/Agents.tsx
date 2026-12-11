import { useId, useMemo, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { ChevronDown } from 'lucide-react';
import { QueryKeys } from 'librechat-data-provider';
import { useInfiniteQuery } from '@tanstack/react-query';
import { DropdownPopup, TooltipAnchor, useLocalize } from '@librechat/client';
import type { MenuItemProps } from '@librechat/client';
import type { ReactElement } from 'react';
import type { ChatBackend } from '../../core/transport/backend';
import { backendId } from './backend';

export type AgentPickerProps = {
  backend: Pick<ChatBackend, 'listAgents'>;
  sessionKey: string;
  /** The selected agent's id, or `''` before one is chosen. */
  value: string;
  onChange: (id: string) => void;
};

/**
 * The agent a turn runs as, picked from the reader's agents in a menu shaped like LibreChat's
 * model selector. The menu carries the list's own states: loading, empty, a failure with retry,
 * and the next page.
 */
export function AgentPicker({
  backend,
  sessionKey,
  value,
  onChange,
}: AgentPickerProps): ReactElement {
  const localize = useLocalize();
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const agents = useInfiniteQuery({
    queryKey: [QueryKeys.agents, backendId(backend), sessionKey],
    queryFn: ({ pageParam, signal }) =>
      backend.listAgents(typeof pageParam === 'string' ? pageParam : undefined, signal),
    getNextPageParam: (page) => (page.has_more ? page.after || undefined : undefined),
  });
  const options = useMemo(() => {
    const names = new Map<string, string>();
    for (const page of agents.data?.pages ?? []) {
      for (const agent of page.data) names.set(agent.id, agent.name || agent.id);
    }
    return Array.from(names);
  }, [agents.data]);
  const selected = options.find(([id]) => id === value)?.[1];
  const label = localize('com_ui_select_agent');

  const items: MenuItemProps[] = options.map(([id, name]) => ({
    id,
    label: name,
    ariaChecked: id === value,
    ariaRole: 'menuitemradio',
    onClick: () => onChange(id),
  }));
  if (agents.isFetching) {
    items.push({ label: localize('com_ui_loading'), disabled: true });
  } else if (agents.isError) {
    items.push(
      { label: localize('com_agents_error_title'), disabled: true },
      { label: localize('com_ui_retry'), hideOnClick: false, onClick: () => void agents.refetch() },
    );
  } else if (options.length === 0) {
    items.push({ label: localize('com_agents_empty_state_heading'), disabled: true });
  }
  if (agents.hasNextPage && !agents.isFetching) {
    /* `DropdownPopup` draws an item marked `separate` as the divider alone. */
    if (options.length > 0) items.push({ separate: true });
    items.push({
      label: localize('com_ui_load_more'),
      hideOnClick: false,
      onClick: () => void agents.fetchNextPage(),
    });
  }

  return (
    <DropdownPopup
      portal
      focusLoop
      unmountOnHide
      menuId={menuId}
      isOpen={open}
      setIsOpen={setOpen}
      minWidth="14rem"
      items={items}
      trigger={
        <TooltipAnchor
          description={label}
          render={
            <Ariakit.MenuButton
              aria-label={selected ? `${label}, ${selected}` : label}
              aria-busy={agents.isLoading || undefined}
              data-testid="chat-agent-picker"
              className="border-border-light bg-presentation text-text-primary hover:bg-surface-active-alt aria-expanded:bg-surface-active-alt rounded-theme-control duration-theme-fast flex h-9 max-w-xs min-w-0 items-center gap-2 border px-3 py-2 text-sm transition-colors ease-out motion-reduce:transition-none"
            >
              <span dir="auto" className="min-w-0 truncate text-start">
                {selected ?? label}
              </span>
              <ChevronDown className="icon-sm text-text-secondary shrink-0" aria-hidden="true" />
            </Ariakit.MenuButton>
          }
        />
      }
    />
  );
}
