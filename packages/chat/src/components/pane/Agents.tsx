import { createContext, useContext, useId, useMemo, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { ChevronDown, Feather } from 'lucide-react';
import { QueryKeys } from 'librechat-data-provider';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { DropdownPopup, TooltipAnchor, useImageLoad, useLocalize } from '@librechat/client';
import type { Agent, AgentListResponse } from 'librechat-data-provider';
import type { UseInfiniteQueryResult } from '@tanstack/react-query';
import type { Context, ReactElement, ReactNode } from 'react';
import type { MenuItemProps } from '@librechat/client';
import type { ChatBackend } from '../../core/transport/backend';
import type { ChatTarget } from './target';
import { ProtectedImageContext, useMediaBase } from '../../react/parts/media';
import { isLocalImagePath, toAbsoluteFilePath } from '../../core/media';
import { agentTarget, sameTarget } from './target';
import { isDeniedError } from '../../react/retry';
import { useSpecLabel } from './config';
import { backendId } from './backend';

const noOptions: readonly ChatTargetOption[] = [];

export type AgentPickerProps = {
  backend: Pick<ChatBackend, 'listAgents' | 'getStartupConfig'>;
  sessionKey: string;
  /** What the next turn runs against, or `null` before anything is chosen. */
  value: ChatTarget | null;
  /** The host's own choices, listed above the reader's agents. */
  options?: readonly ChatTargetOption[];
  describe?: ChatPanelDescribe;
  /** `known` is whether the choice came from the reader's agents. */
  onChange: (target: ChatTarget, known: boolean) => void;
  /** Rows at the end of the menu, as Ariakit menu items. */
  children?: ReactNode;
};

/** One choice a host adds to the panel's picker. */
export type ChatTargetOption = {
  target: ChatTarget;
  label: string;
  /** A line of text under the label. */
  description?: string;
  icon?: ReactNode;
};

/** Describes one of the reader's agents in the picker. Without an `icon`, an agent that has a
 *  picture shows it. */
export type ChatPanelDescribe = (
  agent: Agent,
) => Pick<ChatTargetOption, 'description' | 'icon'> | undefined;

/** A row of the menu whose label has a line of text under it, which a screen reader hears as the
 *  row's description. */
function describedRow({
  label,
  description,
  icon,
}: Omit<ChatTargetOption, 'target'>): MenuItemProps {
  if (!description) {
    return { label, icon };
  }
  return {
    label,
    ariaLabel: label,
    render: (props) => (
      <div {...props} aria-description={description}>
        {icon != null && (
          <span className="size-theme-icon me-2 shrink-0 [&>svg]:size-full" aria-hidden="true">
            {icon}
          </span>
        )}
        <span className="flex min-w-0 flex-col">
          <span dir="auto">{label}</span>
          <span dir="auto" className="text-text-secondary max-w-xs text-xs">
            {description}
          </span>
        </span>
      </div>
    ),
  };
}

type AgentListProps = { backend: Pick<ChatBackend, 'listAgents'>; sessionKey: string };

/** Where one agent read on its own is cached. */
export const agentKey = (
  backend: object,
  sessionKey: string,
  agentId: string | undefined,
): unknown[] => [QueryKeys.agent, backendId(backend), sessionKey, agentId];

/** The reader's agents, page by page. Every reader of it in a panel shares one request. */
export function useAgentList({
  backend,
  sessionKey,
}: AgentListProps): UseInfiniteQueryResult<AgentListResponse> {
  return useInfiniteQuery({
    queryKey: [QueryKeys.agents, backendId(backend), sessionKey],
    queryFn: ({ pageParam, signal }) =>
      backend.listAgents(typeof pageParam === 'string' ? pageParam : undefined, signal),
    getNextPageParam: (page) => (page.has_more ? page.after || undefined : undefined),
  });
}

const noAgents: ReadonlyMap<string, Agent> = new Map();
const AgentsContext: Context<ReadonlyMap<string, Agent>> = createContext(noAgents);

/** Gives the rows below it the agents the picker lists, so a reply is drawn as its agent from
 *  the list already loaded. */
export function AgentsProvider({
  backend,
  sessionKey,
  children,
}: AgentListProps & { children: ReactNode }): ReactElement {
  const { data } = useAgentList({ backend, sessionKey });
  const agents = useMemo(() => {
    const byId = new Map<string, Agent>();
    for (const page of data?.pages ?? []) {
      for (const agent of page.data) byId.set(agent.id, agent);
    }
    return byId;
  }, [data]);
  return <AgentsContext.Provider value={agents}>{children}</AgentsContext.Provider>;
}

const toDataURL = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

/**
 * Where an agent's avatar can be drawn from on the host's page. One stored on the LibreChat server
 * is a path there, which may need the reader's sign-in, so it is read through the backend, once
 * for every row that draws it. Nothing until it has loaded.
 */
function useAvatar(filepath: string | undefined): string | undefined {
  const base = useMediaBase();
  const load = useContext(ProtectedImageContext);
  const url = filepath ? toAbsoluteFilePath(filepath, base) : undefined;
  const path = url?.startsWith(`${base}/`) ? url.slice(base.length) : undefined;
  const stored = load != null && path != null && isLocalImagePath(path);
  const { data } = useQuery({
    queryKey: [QueryKeys.agents, 'avatar', base, path],
    /* Not tied to a row: the rows remount as a conversation opens, and the read outlives that. */
    queryFn: async () => (stored ? toDataURL(await load(path)) : undefined),
    enabled: stored,
    staleTime: Infinity,
    cacheTime: Infinity,
  });
  return stored ? data : url;
}

/** The listed agent `id` names, with an avatar the host's page can draw; nothing for one the
 *  reader's loaded list does not hold. */
export function useListedAgent(id: string | null | undefined): Agent | undefined {
  const agents = useContext(AgentsContext);
  const agent = id ? agents.get(id) : undefined;
  const filepath = useAvatar(agent?.avatar?.filepath);
  return useMemo(
    () =>
      agent && { ...agent, avatar: agent.avatar && { ...agent.avatar, filepath: filepath ?? '' } },
    [agent, filepath],
  );
}

/** An agent's own picture, as its replies show it, and their feather when it cannot be read. */
function AgentPicture({ filepath }: { filepath: string }): ReactElement {
  const { src, showImage, imgRef, onLoad, onError } = useImageLoad(useAvatar(filepath));
  if (!showImage || src == null) {
    return <Feather className="text-text-tertiary" aria-hidden="true" />;
  }
  return (
    <img
      ref={imgRef}
      src={src}
      alt=""
      className="avatar-stroke size-full rounded-full object-cover"
      onLoad={onLoad}
      onError={onError}
    />
  );
}

/**
 * The agent a turn runs as, picked from the reader's agents in a menu shaped like LibreChat's
 * model selector. The menu carries the list's own states: loading, empty, a failure with retry,
 * and the next page.
 */
export function AgentPicker({
  backend,
  sessionKey,
  value,
  options: added = noOptions,
  describe,
  onChange,
  children,
}: AgentPickerProps): ReactElement {
  const localize = useLocalize();
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const [pageError, setPageError] = useState<unknown>();
  const agents = useAgentList({ backend, sessionKey });
  const pageFailed = agents.isError && pageError !== undefined && pageError === agents.error;
  const loadMore = async () => {
    const result = await agents.fetchNextPage({ cancelRefetch: false });
    setPageError(result.isError ? result.error : undefined);
  };
  const options = useMemo(() => {
    const byId = new Map<string, Agent>();
    for (const page of agents.data?.pages ?? []) {
      for (const agent of page.data) byId.set(agent.id, agent);
    }
    return Array.from(byId.values());
  }, [agents.data]);
  const picked = added.find(({ target }) => sameTarget(target, value));
  /* An agent the loaded pages do not hold was read on its own when it was chosen. */
  const { data: read } = useQuery<Agent>({
    queryKey: agentKey(backend, sessionKey, value?.agentId),
    enabled: false,
  });
  const spec = useSpecLabel(backend, picked ? undefined : value?.spec);
  const listed = options.find(({ id }) => id === value?.agentId);
  const agentName = listed ? listed.name || listed.id : read?.name;
  /* A spec's own name is an identifier, so it stands in only once there is no label to wait for. */
  const waiting = value?.spec != null && spec === undefined;
  const plain = waiting || value?.agentId ? undefined : (spec ?? value?.spec ?? value?.model);
  const selected = picked?.label ?? agentName ?? plain ?? undefined;
  const label = localize('com_ui_select_agent');

  const items: MenuItemProps[] = added.map(({ target, ...shown }) => ({
    ...describedRow(shown),
    ariaChecked: sameTarget(target, value),
    ariaRole: 'menuitemradio',
    onClick: () => onChange(target, false),
  }));
  if (added.length > 0) {
    items.push({ separate: true });
  }
  for (const agent of options) {
    const { id, name, avatar } = agent;
    const shown = describe?.(agent);
    const picture = avatar?.filepath ? <AgentPicture filepath={avatar.filepath} /> : undefined;
    items.push({
      ...describedRow({
        label: name || id,
        description: shown?.description,
        icon: shown?.icon === undefined ? picture : shown.icon,
      }),
      id,
      ariaChecked: id === value?.agentId && !picked,
      ariaRole: 'menuitemradio',
      onClick: () => onChange(agentTarget(id), true),
    });
  }
  if (agents.isFetching) {
    items.push({
      label: localize('com_ui_loading'),
      disabled: true,
      className: 'aria-disabled:opacity-100',
    });
  } else if (agents.isError) {
    items.push({
      label: localize('com_ui_agents_load_error'),
      disabled: true,
      className: 'aria-disabled:opacity-100',
    });
    if (!isDeniedError(agents.error)) {
      items.push({
        label: localize('com_ui_retry'),
        hideOnClick: false,
        onClick: () => void (pageFailed ? loadMore() : agents.refetch({ cancelRefetch: false })),
      });
    }
  } else if (options.length === 0) {
    items.push({
      label: localize('com_agents_empty_state_heading'),
      disabled: true,
      className: 'aria-disabled:opacity-100',
    });
  }
  if (agents.hasNextPage && !agents.isFetching && !agents.isError) {
    /* `DropdownPopup` draws an item marked `separate` as the divider alone. */
    if (options.length > 0) items.push({ separate: true });
    items.push({
      label: localize('com_ui_load_more'),
      hideOnClick: false,
      onClick: () => void loadMore(),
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
    >
      {children && (
        <>
          <Ariakit.MenuSeparator className="border-border-medium my-1 h-px" />
          {children}
        </>
      )}
    </DropdownPopup>
  );
}
