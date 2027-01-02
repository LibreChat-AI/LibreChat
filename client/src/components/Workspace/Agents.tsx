import { useRef, useMemo, useState, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { EmptyState, SectionIcons } from '@librechat/client';
import { PermissionTypes, Permissions, SystemRoles } from 'librechat-data-provider';
import type { Entry, Filter, Item, Place, Show, Sort } from '~/components/Agents/List';
import {
  List,
  Problem,
  ABILITIES,
  useAgentRows,
  useOffline,
  ABILITY_IDS,
} from '~/components/Agents/List';
import { useLocalize, useHasAccess, useAuthContext, useClockFormat, useWeekStart } from '~/hooks';
import { AgentPanelProvider, useAgentPanelContext } from '~/Providers/AgentPanelContext';
import AgentAdminSettings from '~/components/SidePanel/Agents/AdminSettings';
import useLoadFailure, { useStaleFailure } from '~/hooks/useLoadFailure';
import AgentPanel from '~/components/SidePanel/Agents/AgentPanel';
import { ClockContext, WorkspaceActions } from './presentation';
import useRetryDelays from '~/components/Marketplace/delays';
import LoadError from '~/components/ui/LoadError';
import CreateButton from './CreateButton';
import { withAgent } from './params';
import WorkspaceTabs from './Tabs';

const SHOWS: readonly Show[] = ['all', 'mine', 'shared'];
const SORTS: readonly Sort[] = ['updated', 'oldest', 'name'];
const ALL = 'all';

const oneOf = <T extends string>(value: string | null, values: readonly T[]): T =>
  values.find((item) => item === value) ?? values[0];

function Editor({ agentId, onAdopt }: { agentId: string; onAdopt: (id: string) => void }) {
  const { agent_id } = useAgentPanelContext();
  const [, setParams] = useSearchParams();
  useEffect(() => {
    const selected = agent_id ?? 'new';
    if (selected !== agentId) {
      onAdopt(selected);
      setParams(withAgent(selected), { replace: true });
    }
  }, [agent_id, agentId, onAdopt, setParams]);
  const hour12 = useClockFormat();
  const weekStartsOn = useWeekStart();
  const clock = useMemo(() => ({ hour12, weekStartsOn }), [hour12, weekStartsOn]);
  return (
    <ClockContext.Provider value={clock}>
      <AgentPanel />
    </ClockContext.Provider>
  );
}

function Agents({ place }: { place: React.MutableRefObject<Place> }) {
  const localize = useLocalize();
  const { language } = useTranslation().i18n;
  const [params, setParams] = useSearchParams();
  const q = params.get('q') ?? '';
  const show = oneOf(params.get('show'), SHOWS);
  const sort = oneOf(params.get('sort'), SORTS);
  const category = params.get('category') ?? ALL;
  const ability = ABILITY_IDS.find((id) => id === params.get('ability')) ?? ALL;
  const { user } = useAuthContext();
  const isAdmin = user?.role === SystemRoles.ADMIN;
  const canCreate = useHasAccess({
    permissionType: PermissionTypes.AGENTS,
    permission: Permissions.CREATE,
  });
  const { query, items, labels } = useAgentRows({
    q,
    show,
    sort,
    category: category === ALL ? undefined : category,
    ability,
  });
  const failure = useLoadFailure(query);
  const stale = useStaleFailure(query);
  const delays = useRetryDelays();
  const total = items?.length ?? 0;

  const set = useCallback(
    (changes: Record<string, string | undefined>, replace = false) =>
      setParams(
        (previous) => {
          const next = new URLSearchParams(previous);
          Object.entries(changes).forEach(([key, value]) =>
            value ? next.set(key, value) : next.delete(key),
          );
          return next;
        },
        { replace },
      ),
    [setParams],
  );
  const clear = () =>
    set({ q: undefined, category: undefined, ability: undefined, sort: undefined });

  const entries = useMemo(
    () =>
      (items ?? []).map(
        ({ agent, ...item }: Item): Entry => ({
          ...item,
          onOpen: () => setParams(withAgent(agent.id)),
        }),
      ),
    [items, setParams],
  );

  const filters = useMemo((): Filter[] => {
    const categories = new Map(labels);
    categories.delete(ALL);
    categories.delete('promoted');
    if (category !== ALL && !categories.has(category)) {
      categories.set(category, labels.get(category) ?? category);
    }

    const all = { value: ALL, label: localize('com_marketplace_kind_all'), icon: null };
    return [
      {
        id: 'category',
        label: localize('com_ui_category'),
        value: category,
        initial: ALL,
        options: [
          all,
          ...[...categories]
            .sort(([, a], [, b]) => a.localeCompare(b, language))
            .map(([value, label]) => ({ value, label, icon: null })),
        ],
        onChange: (value) => set({ category: value === ALL ? undefined : value }),
      },
      {
        id: 'ability',
        label: localize('com_agents_list_capability'),
        value: ability,
        initial: ALL,
        options: [
          all,
          ...ABILITY_IDS.map((id) => {
            const Icon = ABILITIES[id].icon;
            return {
              value: id,
              label: localize(ABILITIES[id].name),
              icon: <Icon className="size-4" aria-hidden="true" />,
            };
          }),
        ],
        onChange: (value) => set({ ability: value === ALL ? undefined : value }),
      },
      {
        id: 'sort',
        label: localize('com_ui_sort'),
        value: sort,
        initial: 'updated',
        options: [
          { value: 'updated', label: localize('com_agents_list_sort_updated'), icon: null },
          { value: 'oldest', label: localize('com_agents_list_sort_oldest'), icon: null },
          { value: 'name', label: localize('com_ui_name'), icon: null },
        ],
        onChange: (value) => set({ sort: value === 'updated' ? undefined : value }),
      },
    ];
  }, [labels, category, ability, sort, language, localize, set]);

  const narrowed = q !== '' || category !== ALL || ability !== ALL;
  const offline = useOffline(query, total === 0);
  /* An empty list whose refresh failed says so too, rather than that there are none. */
  const lost = total === 0 ? (failure ?? stale) : null;
  const kept = total > 0 ? (stale ?? failure) : null;

  const tabs = [
    { id: 'all' as const, label: localize('com_marketplace_kind_all') },
    { id: 'mine' as const, label: localize('com_marketplace_mine') },
    { id: 'shared' as const, label: localize('com_marketplace_shared') },
  ];
  let empty = {
    icon: SectionIcons.agents,
    title: localize('com_agents_none_title'),
    description: canCreate ? localize('com_agents_none_hint') : undefined,
  };
  if (show !== 'all') {
    empty = {
      icon: SectionIcons.agents,
      title: localize(
        show === 'mine' ? 'com_agents_mine_empty_state_heading' : 'com_agents_list_none_shared',
      ),
      description: undefined,
    };
  }

  return (
    <>
      {(canCreate || isAdmin) && (
        <WorkspaceActions>
          {/* Who may use, create and share agents is set for all of them, so it lives on
            the list rather than inside one agent. */}
          {isAdmin && <AgentAdminSettings iconOnly />}
          {canCreate && (
            <CreateButton
              label={localize('com_ui_agent_new')}
              onClick={() => setParams(withAgent('new'))}
            />
          )}
        </WorkspaceActions>
      )}
      <WorkspaceTabs
        label={localize('com_ui_agents')}
        tabs={items?.length === 0 && !narrowed && show === 'all' ? [] : tabs}
        selected={show}
        onSelect={(id) => set({ show: id === 'all' ? undefined : id })}
      >
        <List
          label={localize('com_ui_agents')}
          groups={[{ id: 'agents', entries }]}
          layout="agents"
          tab={show}
          search={{
            value: q,
            onSearch: (value) => set({ q: value.trim() || undefined }, true),
            label: localize('com_ui_workspace_search_agents'),
            instructions: localize('com_agents_search_instructions'),
          }}
          filters={filters}
          onClear={clear}
          filtered={narrowed}
          loading={query.isLoading && !offline && !lost}
          problem={
            (offline ?? lost) && (
              <Problem
                title={localize('com_ui_agents_load_error')}
                offline={offline}
                failure={lost}
                delays={delays}
              />
            )
          }
          alert={
            kept && <LoadError beside title={localize('com_ui_agents_load_error')} failure={kept} />
          }
          empty={empty}
          hasMore={query.hasNextPage}
          loadingMore={query.isFetchingNextPage}
          held={query.isError}
          onLoadMore={() => void query.fetchNextPage({ cancelRefetch: false })}
          place={place}
        />
      </WorkspaceTabs>
    </>
  );
}

export default function AgentsPage() {
  const localize = useLocalize();
  const [params] = useSearchParams();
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
  const place = useRef<Place>({ offset: 0 });
  const canCreate = useHasAccess({
    permissionType: PermissionTypes.AGENTS,
    permission: Permissions.CREATE,
  });
  if (agentId === 'new' && !canCreate) {
    return <EmptyState icon={SectionIcons.agents} title={localize('com_ui_no_read_access')} />;
  }
  return (
    <section
      className="flex h-full min-h-0 flex-col"
      aria-label={localize('com_ui_agents')}
      data-workspace-full={agentId ? undefined : ''}
    >
      {agentId ? (
        <AgentPanelProvider
          key={session.key}
          initialAgentId={agentId === 'new' ? undefined : agentId}
        >
          <Editor agentId={agentId} onAdopt={onAdopt} />
        </AgentPanelProvider>
      ) : (
        <Agents place={place} />
      )}
    </section>
  );
}
