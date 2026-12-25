import { useRef, useId, useState, useEffect, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { EmptyState, FilterInput, SectionIcons } from '@librechat/client';
import {
  QueryKeys,
  PermissionBits,
  PermissionTypes,
  Permissions,
  SystemRoles,
} from 'librechat-data-provider';
import type { ApiError } from '~/components/Agents/ErrorDisplay';
import { useOnline, useDebounce, useLocalize, useHasAccess, useAuthContext } from '~/hooks';
import { AgentPanelProvider, useAgentPanelContext } from '~/Providers/AgentPanelContext';
import AgentAdminSettings from '~/components/SidePanel/Agents/AdminSettings';
import { WorkspaceActions, WorkspaceSearch } from './presentation';
import AgentPanel from '~/components/SidePanel/Agents/AgentPanel';
import EdgeFades, { fadeInset } from '~/components/ui/EdgeFades';
import { useListAgentsInfiniteQuery } from '~/data-provider';
import ErrorDisplay from '~/components/Agents/ErrorDisplay';
import useLoadFailure from '~/hooks/useLoadFailure';
import useAnchor from '~/components/ui/anchor';
import { insertUserName } from '~/utils/name';
import { TileSkeletons } from './Skeletons';
import CreateButton from './CreateButton';
import { TileGrid, Tile } from './Tile';
import { cn } from '~/utils';

/** The editor lays out the whole page itself: its form, its preview and its own bar. */
function Editor({ agentId, onAdopt }: { agentId: string; onAdopt: (id: string) => void }) {
  const { agent_id } = useAgentPanelContext();
  const [, setParams] = useSearchParams();
  useEffect(() => {
    const selected = agent_id ?? 'new';
    if (selected !== agentId) {
      onAdopt(selected);
      setParams({ agent: selected }, { replace: true });
    }
  }, [agent_id, agentId, onAdopt, setParams]);
  return <AgentPanel />;
}

export default function Agents() {
  const localize = useLocalize();
  const [params, setParams] = useSearchParams();
  const agentId = params.get('agent');
  /* The editor stays mounted when the URL follows it, as when a new agent is stored and the
     route moves from `new` to its id while its avatar may still be uploading; only a move
     made from outside the editor opens a fresh one. */
  const adopted = useRef<string | null>(null);
  const onAdopt = useCallback((id: string) => {
    adopted.current = id;
  }, []);
  const [session, setSession] = useState({ id: agentId, key: agentId ?? '' });
  if (session.id !== agentId) {
    const followed = agentId != null && adopted.current === agentId;
    adopted.current = null;
    setSession({ id: agentId, key: followed ? session.key : (agentId ?? '') });
  }
  const [search, setSearch] = useState('');
  const searchId = useId();
  const query = useDebounce(search, 250);
  const online = useOnline();
  const { user } = useAuthContext();
  const isAdmin = user?.role === SystemRoles.ADMIN;
  const canCreate = useHasAccess({
    permissionType: PermissionTypes.AGENTS,
    permission: Permissions.CREATE,
  });
  const queryClient = useQueryClient();
  const listParams = {
    requiredPermission: PermissionBits.VIEW,
    ...(query ? { search: query } : {}),
    limit: 25,
  };
  const agents = useListAgentsInfiniteQuery(listParams, { enabled: !agentId });
  /** Kept while the first load is asked again, so the card stays and counts its retries. */
  const failure = useLoadFailure(agents);
  const rows = agents.data?.pages.flatMap((page) => page.data) ?? [];
  const anchor = useAnchor<HTMLDivElement>(rows.length === 0);
  if (agentId === 'new' && !canCreate) {
    return <EmptyState icon={SectionIcons.agents} title={localize('com_ui_no_read_access')} />;
  }
  /** Queries here keep retrying while offline, so without this the list would show a spinner
   *  through every retry. The browser's offline flag is only trusted when it says offline. */
  const offline =
    rows.length === 0 && (agents.fetchStatus === 'paused' || (!online && agents.isLoading));
  const errorCard = (
    <div ref={anchor} className="w-full pt-2 pb-5">
      <ErrorDisplay
        error={
          offline
            ? { code: 'ERR_NETWORK', message: 'Network Error' }
            : (((failure?.error ?? agents.error) as ApiError | null) ?? localize('com_ui_error'))
        }
        onRetry={() => {
          /* Rows on screen do not mean a page failed: a refresh on focus or reconnect fails
             the same way, and only a failed page asks for the next cursor again. */
          const meta: { fetchMore?: { direction?: string } } | undefined =
            queryClient.getQueryState([QueryKeys.agents, listParams])?.fetchMeta;
          void (meta?.fetchMore?.direction === 'forward'
            ? agents.fetchNextPage({ cancelRefetch: false })
            : agents.refetch({ cancelRefetch: false }));
        }}
        isRetrying={agents.isFetching}
        context={{ searchQuery: query }}
      />
    </div>
  );
  return (
    <section className="flex h-full min-h-0 flex-col" aria-label={localize('com_ui_agents')}>
      {/* The editor has nothing to search, so its bar leads back to the list instead. */}
      {!agentId && (
        <WorkspaceSearch>
          <div className="min-w-0 flex-1">
            <FilterInput
              inputId={searchId}
              label={localize('com_ui_workspace_search_agents')}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              resultCount={
                query !== search || agents.isLoading || agents.isError || agents.isPreviousData
                  ? undefined
                  : rows.length
              }
              hasMoreResults={agents.hasNextPage === true}
            />
          </div>
        </WorkspaceSearch>
      )}
      {!agentId && (canCreate || isAdmin) && (
        <WorkspaceActions>
          {/* Who may use, create and share agents is set for all of them, so it lives on
            the list rather than inside one agent. */}
          {isAdmin && <AgentAdminSettings iconOnly />}
          {canCreate && (
            <CreateButton
              label={localize('com_ui_agent_new')}
              onClick={() => setParams({ agent: 'new' })}
            />
          )}
        </WorkspaceActions>
      )}
      {agentId ? (
        <AgentPanelProvider
          key={session.key}
          initialAgentId={agentId === 'new' ? undefined : agentId}
        >
          <Editor agentId={agentId} onAdopt={onAdopt} />
        </AgentPanelProvider>
      ) : (
        <>
          <div className="relative flex min-h-0 flex-1 flex-col">
            <div
              className={cn(
                'min-h-0 flex-1 overflow-y-auto has-[>[data-empty-state]]:flex has-[>[data-empty-state]]:flex-col',
                fadeInset,
              )}
            >
              {agents.isLoading && !offline && !failure && (
                <>
                  <span className="sr-only" role="status">
                    {localize('com_ui_loading')}
                  </span>
                  <TileSkeletons />
                </>
              )}
              {/* Offline, React Query pauses the request instead of failing it, which would
                otherwise leave a spinner up for as long as the connection is gone. */}
              {offline && errorCard}
              {/* With nothing loaded the card stands in for the list; after a failed page it
                sits below the rows already shown, and retries that page rather than the list. */}
              {!offline &&
                rows.length === 0 &&
                (failure != null || (!agents.isLoading && agents.isError)) &&
                errorCard}
              {!agents.isLoading && !agents.isError && rows.length === 0 && query !== '' && (
                <EmptyState
                  icon={SectionIcons.agents}
                  title={localize('com_ui_no_results_found')}
                  description={localize('com_agents_search_no_results', { query })}
                />
              )}
              {!agents.isLoading && !agents.isError && rows.length === 0 && query === '' && (
                <EmptyState
                  icon={SectionIcons.agents}
                  title={localize('com_agents_none_title')}
                  description={canCreate ? localize('com_agents_none_hint') : undefined}
                />
              )}
              {rows.length > 0 && (
                <TileGrid
                  label={localize('com_ui_agents')}
                  hasMore={agents.hasNextPage === true}
                  loading={agents.isFetchingNextPage}
                  disabled={agents.isError}
                  onLoadMore={() => {
                    void agents.fetchNextPage({ cancelRefetch: false });
                  }}
                >
                  {rows.map((agent) => (
                    <Tile
                      key={agent.id}
                      icon={SectionIcons.agents}
                      image={agent.avatar?.filepath}
                      title={agent.name ?? ''}
                      description={insertUserName(agent.description ?? '', user?.name) || undefined}
                      onClick={() => setParams({ agent: agent.id })}
                    />
                  ))}
                </TileGrid>
              )}
              {rows.length > 0 && agents.isError && errorCard}
            </div>
            <EdgeFades surface="page" />
          </div>
        </>
      )}
    </section>
  );
}
