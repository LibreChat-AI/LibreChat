import { useEffect, useMemo, useState } from 'react';
import { Workflow } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import {
  Tabs,
  Alert,
  Button,
  TabsList,
  Skeleton,
  Dropdown,
  FilterInput,
  TabsContent,
  TabsTrigger,
} from '@librechat/client';
import type {
  ConnectionChoice,
  EventActivity,
  Subscription,
  TSchedule,
  TScheduleRunEntry,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';
import {
  useEventConnections,
  useEventSetupAccess,
  useAllEventSubscriptions,
} from '~/data-provider/Events';
import { useSchedulesQuery, useGetStartupConfig, useScheduleRunHistory } from '~/data-provider';
import { useChatProjectNames } from '~/components/SidePanel/Schedules/useScheduleProjects';
import { ActivityFeed, ActivityList } from '~/components/SidePanel/Agents/Events/Activity';
import { useClockFormat, useHasAccess, useLocalize, useAuthContext } from '~/hooks';
import { schedulesEnabled } from '~/components/SidePanel/Schedules/enabled';
import { eventLabels } from '~/components/SidePanel/Agents/Events/labels';
import ScheduleCard from '~/components/SidePanel/Schedules/ScheduleCard';
import EventCard from '~/components/SidePanel/Agents/Events/EventCard';
import useRunSync from '~/components/SidePanel/Schedules/useRunSync';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { sourceLabels } from '~/components/Events/Provider';
import Connections from '~/components/Events/Connections';
import useAgentsMap from '~/hooks/Agents/useAgentsMap';
import Schedule, { NEW_SCHEDULE } from './Schedule';
import Letters from '~/components/Events/Letters';
import Sources from '~/components/Events/Sources';
import Create, { providersOf } from './Create';

export type Tab = 'automations' | 'activity' | 'connections' | 'all';
const TABS: readonly Tab[] = ['automations', 'activity', 'connections', 'all'];
type State = 'all' | 'on' | 'off';

function isTab(value: string | null): value is Tab {
  return value != null && (TABS as readonly string[]).includes(value);
}

function Loading() {
  const localize = useLocalize();
  return (
    <div role="status" className="flex flex-col gap-3">
      <span className="sr-only">{localize('com_ui_loading')}</span>
      {Array.from({ length: 3 }, (_, index) => (
        <div key={index} className="bg-surface-secondary flex flex-col gap-2 rounded-2xl p-4">
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className="h-9 w-full" />
        </div>
      ))}
    </div>
  );
}

/** A titled panel, drawn as the Projects page draws its sections. */
function Panel({
  title,
  action,
  children,
}: {
  title?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="border-border-light bg-surface-secondary flex min-w-0 flex-col rounded-2xl border p-4">
      {(title != null || action != null) && (
        <div className="mb-3 flex min-h-8 items-center justify-between gap-2">
          {title != null && <h2 className="text-text-primary text-sm font-semibold">{title}</h2>}
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

/** An empty tab, drawn as the Projects page draws having no project. */
function Empty({ title, note, action }: { title: string; note?: string; action?: ReactNode }) {
  return (
    <div className="bg-surface-secondary flex flex-col items-center justify-center rounded-2xl px-6 py-16 text-center">
      <span className="bg-surface-tertiary text-text-secondary flex size-14 items-center justify-center rounded-2xl">
        <Workflow className="size-7" aria-hidden="true" />
      </span>
      <h3 className="text-text-primary mt-4 text-base font-semibold text-balance">{title}</h3>
      {note != null && (
        <p className="text-text-secondary mt-1 max-w-sm text-sm text-pretty">{note}</p>
      )}
      {action != null && <div className="mt-5">{action}</div>}
    </div>
  );
}

function Failed({ onRetry, busy }: { onRetry: () => void; busy: boolean }) {
  const localize = useLocalize();
  return (
    <div className="flex flex-col items-start gap-2">
      <Alert variant="error">{localize('com_ui_automations_error')}</Alert>
      <Button type="button" variant="outline" disabled={busy} onClick={onRetry}>
        {localize('com_ui_retry')}
      </Button>
    </div>
  );
}

/**
 * A schedule's run as the activity list shows an event, so both read the same way. A run whose
 * schedule is gone is still listed, by the name the caller is told it was deleted under.
 */
export function scheduleActivity(
  run: TScheduleRunEntry,
  schedule: TSchedule | undefined,
  gone: string,
): EventActivity | null {
  if (run.firedAt == null) return null;
  return {
    id: `schedule:${run.id}`,
    type: 'schedule',
    label: schedule?.name ?? gone,
    receivedAt: run.firedAt,
    outcome: 'queued',
    ...(schedule != null && { agentId: schedule.agent_id }),
    run: {
      status: run.status,
      ...(run.conversationId != null && { conversationId: run.conversationId }),
    },
  };
}

/**
 * Every automation the caller owns, both kinds together: schedules and event subscriptions,
 * each drawn as its pipeline, grouped by agent and narrowed by agent, trigger, state and name.
 */
function Automations({
  focus,
  trigger: asked,
  nameOf,
  canSchedules,
  canEvents,
  canChangeEvents,
  onEditSchedule,
}: {
  focus?: string;
  /** Opens a schedule's page, which is where a schedule is edited on this page. */
  onEditSchedule: (id: string) => void;
  /** The trigger the list opens on, from the address, such as `schedule`. */
  trigger?: string;
  nameOf: (agentId: string) => string | undefined;
  canSchedules: boolean;
  canEvents: boolean;
  /** Whether the caller may change a subscription: switch it, edit it, allow its tools. */
  canChangeEvents: boolean;
}) {
  const localize = useLocalize();
  const schedules = useSchedulesQuery({ enabled: canSchedules });
  const listed = useAllEventSubscriptions(canEvents);
  const connections = useEventConnections(canEvents);
  const projectNames = useChatProjectNames(canSchedules);
  const [agent, setAgent] = useState('all');
  const [chosen, setTrigger] = useState(asked ?? 'all');
  const [state, setState] = useState<State>('all');
  const [search, setSearch] = useState('');
  const subscriptions = useMemo(() => listed.data?.subscriptions ?? [], [listed.data]);
  const scheduled = useMemo(() => schedules.data?.schedules ?? [], [schedules.data]);
  const choices: ConnectionChoice[] = useMemo(() => connections.data ?? [], [connections.data]);

  const loading =
    (canSchedules && schedules.isLoading) ||
    (canEvents && (listed.isLoading || connections.isLoading));

  // Moves to a linked subscription once its row is drawn: not while the page still loads.
  useEffect(() => {
    if (loading || focus == null || subscriptions.length === 0) return;
    const row = document.querySelector<HTMLElement>(`[data-subscription="${CSS.escape(focus)}"]`);
    row?.scrollIntoView?.({ block: 'center' });
    row?.focus();
  }, [loading, focus, subscriptions.length]);

  const providerOf = (subscription: Subscription) =>
    choices.find((choice) => choice.id === subscription.connection)?.provider;
  const agents = [
    ...new Set([
      ...scheduled.map((schedule) => schedule.agent_id),
      ...subscriptions.map((subscription) => subscription.agentId),
    ]),
  ];
  const kinds = [
    ...(scheduled.length > 0 ? ['schedule'] : []),
    ...providersOf(choices).filter((provider) =>
      subscriptions.some((subscription) => providerOf(subscription) === provider),
    ),
  ];
  // A trigger from the address that none of the caller's automations has lists them all.
  const trigger = chosen === 'all' || kinds.includes(chosen) ? chosen : 'all';
  const query = search.trim().toLowerCase();
  /** A subscription is named by its events, as its card is. */
  const titleOf = (subscription: Subscription) =>
    subscription.events
      .map((type) => (type in eventLabels ? localize(eventLabels[type]) : type))
      .join(', ');
  const keep = (agentId: string, kind: string | undefined, enabled: boolean, title: string) =>
    (agent === 'all' || agentId === agent) &&
    (trigger === 'all' || kind === trigger) &&
    (state === 'all' || enabled === (state === 'on')) &&
    (query === '' || title.toLowerCase().includes(query));
  const shownSchedules = scheduled.filter((schedule) =>
    keep(schedule.agent_id, 'schedule', schedule.enabled, schedule.name),
  );
  const shownSubscriptions = subscriptions.filter((subscription) =>
    keep(
      subscription.agentId,
      providerOf(subscription),
      subscription.enabled,
      titleOf(subscription),
    ),
  );
  const shown = shownSchedules.length + shownSubscriptions.length;
  const maxPerUser = schedules.data?.limits.maxPerUser;
  const shownAgents = agents.filter(
    (id) =>
      shownSchedules.some((schedule) => schedule.agent_id === id) ||
      shownSubscriptions.some((subscription) => subscription.agentId === id),
  );
  const failed =
    (canSchedules && schedules.isError) || (canEvents && (listed.isError || connections.isError));

  return (
    <div className="flex flex-col gap-4">
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
        <h2 className="text-text-primary text-sm font-medium">
          {localize('com_ui_automations_yours')}
        </h2>
        <div className="flex flex-1 flex-wrap items-center gap-2">
          <Dropdown
            value={agent}
            onChange={setAgent}
            ariaLabel={localize('com_ui_automations_filter_agent')}
            testId="automations-filter-agent"
            options={[
              { value: 'all', label: localize('com_ui_automations_all_agents') },
              ...agents.map((id) => ({ value: id, label: nameOf(id) ?? id })),
            ]}
          />
          <Dropdown
            value={trigger}
            onChange={setTrigger}
            ariaLabel={localize('com_ui_automations_filter_trigger')}
            testId="automations-filter-trigger"
            options={[
              { value: 'all', label: localize('com_ui_automations_all_triggers') },
              ...kinds.map((kind) => ({
                value: kind,
                label:
                  kind === 'schedule'
                    ? localize('com_ui_automations_trigger_schedule')
                    : localize(sourceLabels[kind as keyof typeof sourceLabels]),
              })),
            ]}
          />
          <Dropdown
            value={state}
            onChange={(value) => setState(value as State)}
            ariaLabel={localize('com_ui_automations_filter_state')}
            testId="automations-filter-state"
            options={[
              { value: 'all', label: localize('com_ui_automations_all_states') },
              { value: 'on', label: localize('com_ui_automations_state_on') },
              { value: 'off', label: localize('com_ui_automations_state_off') },
            ]}
          />
          <div className="min-w-48 flex-1">
            <FilterInput
              inputId="automations-filter"
              surface="presentation"
              label={localize('com_ui_automations_filter_name')}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
        </div>
      </div>
      {loading ? (
        <Loading />
      ) : (
        <>
          {/* Focus stays in the field while the list changes, so the match count is announced. */}
          <div aria-live="polite" aria-atomic="true" className="sr-only">
            {query === ''
              ? ''
              : localize(
                  shown === 1 ? 'com_ui_search_result_count' : 'com_ui_search_results_count',
                  {
                    count: shown,
                  },
                )}
          </div>
          {canEvents && listed.data?.recorded === false && (
            <Alert variant="warning">{localize('com_ui_events_not_recorded')}</Alert>
          )}
          {failed && (
            <Failed
              busy={schedules.isFetching || listed.isFetching || connections.isFetching}
              onRetry={() => {
                if (canSchedules) void schedules.refetch();
                if (canEvents) {
                  void listed.refetch();
                  void connections.refetch();
                }
              }}
            />
          )}
          {!failed && agents.length === 0 && <Empty title={localize('com_ui_automations_empty')} />}
          {!failed && agents.length > 0 && shownAgents.length === 0 && (
            <Empty title={localize('com_ui_automations_none_match')} />
          )}
          {shownAgents.length > 0 &&
            shownAgents.map((agentId) => (
              <section
                key={agentId}
                aria-labelledby={`automations-agent-${agentId}`}
                className="border-border-light bg-surface-secondary flex min-w-0 flex-col rounded-2xl border p-3"
              >
                <h2
                  id={`automations-agent-${agentId}`}
                  className="text-text-primary mb-2 px-1 text-sm font-semibold"
                >
                  {nameOf(agentId) ?? agentId}
                </h2>
                <ul data-testid="automations-list" className="flex flex-col gap-1">
                  {shownSchedules
                    .filter((schedule) => schedule.agent_id === agentId)
                    .map((schedule) => (
                      <li key={schedule.id} data-schedule={schedule.id}>
                        <ScheduleCard
                          schedule={schedule}
                          pipeline={true}
                          onEdit={(item) => onEditSchedule(item.id)}
                          consentEnabled={schedules.data?.limits.mcpConsent === true}
                          projectName={
                            schedule.chatProjectId
                              ? (projectNames.get(schedule.chatProjectId) ?? schedule.chatProjectId)
                              : null
                          }
                        />
                      </li>
                    ))}
                  {shownSubscriptions
                    .filter((subscription) => subscription.agentId === agentId)
                    .map((subscription) => (
                      <EventCard
                        key={subscription.id}
                        agentId={agentId}
                        subscription={subscription}
                        connections={choices}
                        canWrite={canChangeEvents}
                        decided={listed.data?.actors}
                        placeholders={listed.data?.placeholders === true}
                      />
                    ))}
                </ul>
              </section>
            ))}
          {canSchedules && !schedules.isError && maxPerUser !== undefined && (
            <p className="text-text-secondary text-xs">
              {localize('com_ui_schedules_used', { used: scheduled.length, max: maxPerUser })}
            </p>
          )}
        </>
      )}
    </div>
  );
}

/**
 * What the caller's automations did: event activity and every schedule run, in time order. The
 * schedules list names each run's schedule, so it and the run history are both read before
 * anything is shown, and either still loading or failed is said as such, never shown as a
 * history with no schedule in it.
 */
function Activity({
  schedules,
  history,
  canSchedules,
  canEvents,
  nameOf,
}: {
  schedules: ReturnType<typeof useSchedulesQuery>;
  history: ReturnType<typeof useScheduleRunHistory>;
  canSchedules: boolean;
  canEvents: boolean;
  nameOf: (agentId: string) => string | undefined;
}) {
  const localize = useLocalize();
  const gone = localize('com_ui_automations_schedule_deleted');
  const scheduleRuns = useMemo(() => {
    const byId = new Map((schedules.data?.schedules ?? []).map((one) => [one.id, one]));
    return (history.data?.pages ?? []).flatMap((page) =>
      page.runs.flatMap((run) => {
        const entry = scheduleActivity(run, byId.get(run.scheduleId), gone);
        return entry ? [entry] : [];
      }),
    );
  }, [schedules.data, history.data, gone]);
  if (canSchedules && (schedules.isLoading || history.isLoading)) return <Loading />;
  if (canSchedules && (schedules.isError || history.isError)) {
    return (
      <Failed
        busy={schedules.isFetching || history.isFetching}
        onRetry={() => {
          if (schedules.isError) void schedules.refetch();
          if (history.isError) void history.refetch();
        }}
      />
    );
  }
  return (
    <Panel title={localize('com_ui_automations_recent_activity')}>
      <ActivityFeed
        scope="mine"
        nameOf={nameOf}
        enabled={canEvents}
        extra={scheduleRuns}
        more={canSchedules ? history : undefined}
      />
    </Panel>
  );
}

function Setup({
  access,
  hour12,
}: {
  access: ReturnType<typeof useEventSetupAccess>;
  hour12: boolean;
}) {
  if (access.isLoading) return <Loading />;
  if (access.isError || access.data == null) {
    return <Failed busy={access.isFetching} onRetry={() => void access.refetch()} />;
  }
  return (
    <div className="flex flex-col gap-4">
      <Connections access={access.data} webhooks={<Sources access={access.data} />} />
      <Panel>
        <Letters access={access.data} hour12={hour12} />
      </Panel>
    </div>
  );
}

/**
 * Everything that runs an agent with nobody at the keyboard, in one place: the caller's
 * schedules and event subscriptions as pipelines, what they did, the connections events come
 * through, and for whoever manages events what every owner's events did. The tab and a
 * subscription to move to are kept in the address, so a link can open either.
 */
export default function AutomationsBody() {
  const { data: startupConfig } = useGetStartupConfig();
  const localize = useLocalize();
  const isSmallScreen = useDrawerViewport();
  if (startupConfig?.automationsUnavailable === 'clustered') {
    return (
      <main className="bg-surface-primary-alt text-text-primary flex h-full flex-col gap-4 p-4 md:p-6">
        <header className="flex items-center gap-3">
          {isSmallScreen ? <OpenSidebar className="size-9 shrink-0" /> : null}
          <h1 className="text-base font-semibold">{localize('com_ui_automations')}</h1>
        </header>
        <Alert variant="warning">{localize('com_ui_automations_unavailable_clustered')}</Alert>
      </main>
    );
  }
  return (
    <AvailableAutomations
      schedulesOn={schedulesEnabled(startupConfig?.interface?.schedules)}
      isSmallScreen={isSmallScreen}
    />
  );
}

function AvailableAutomations({
  schedulesOn,
  isSmallScreen,
}: {
  schedulesOn: boolean;
  isSmallScreen: boolean;
}) {
  const localize = useLocalize();
  const hour12 = useClockFormat();
  const { isAuthenticated } = useAuthContext();
  const [params, setParams] = useSearchParams();
  const mayUseSchedules = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.USE,
  });
  // The permission defaults to granted; whether the deployment runs schedules is its own switch.
  const canSchedules = mayUseSchedules && schedulesOn;
  const canEvents = useHasAccess({
    permissionType: PermissionTypes.AGENT_EVENTS,
    permission: Permissions.USE,
  });
  const canChangeEvents = useHasAccess({
    permissionType: PermissionTypes.AGENT_EVENTS,
    permission: Permissions.CREATE,
  });
  const access = useEventSetupAccess(isAuthenticated);
  const schedules = useSchedulesQuery({ enabled: canSchedules });
  // A run that fires while this page is open has its chat put in the sidebar.
  useRunSync(schedules.data?.schedules, schedules.dataUpdatedAt);
  const agents = useAgentsMap({ isAuthenticated, enabled: isAuthenticated });
  const nameOf = (agentId: string) => agents?.[agentId]?.name ?? undefined;
  const pickable = useMemo(
    () => Object.entries(agents ?? {}).map(([id, agent]) => ({ id, name: agent?.name || id })),
    [agents],
  );
  const asked = params.get('tab');
  const manage = access.data?.manage === true;
  // Connections are set up by whoever holds the events grants, with or without using events.
  // An access read that failed is shown with its retry rather than hiding the tab outright.
  const setup = canEvents || access.isError || access.data?.read === true || manage;
  const tab: Tab = isTab(asked) && (asked !== 'all' || manage) ? asked : 'automations';
  const focus = params.get('subscription') ?? undefined;
  // Read only while the history is on screen; it pages back on its own from there.
  const history = useScheduleRunHistory(canSchedules && tab === 'activity' && focus == null);

  /** A schedule is a page of its own, named in the address so Back leaves it. */
  const openSchedule = (id: string | null) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (id == null) next.delete('schedule');
        else next.set('schedule', id);
        return next;
      },
      { replace: false },
    );
  const editing = canSchedules ? params.get('schedule') : null;

  if (editing != null) {
    return (
      <main className="bg-surface-primary-alt text-text-primary flex h-full min-h-0 flex-col overflow-auto">
        <Schedule id={editing} onLeave={() => openSchedule(null)} />
      </main>
    );
  }

  return (
    <main className="bg-surface-primary-alt text-text-primary flex h-full min-h-0 flex-col overflow-auto">
      <Tabs
        value={tab}
        onValueChange={(value) => setParams(value === 'automations' ? {} : { tab: value })}
        className="flex flex-1 flex-col"
      >
        <header className="border-border-light bg-surface-primary-alt sticky top-0 z-10 border-b">
          <div className="flex min-h-14 w-full flex-wrap items-center gap-3 px-4 py-2.5 md:flex-nowrap md:px-6">
            {isSmallScreen ? <OpenSidebar className="size-9 shrink-0" /> : null}
            <h1 className="text-text-primary shrink-0 text-base font-semibold">
              {localize('com_ui_automations')}
            </h1>
            <TabsList
              aria-label={localize('com_ui_automations')}
              className="order-last w-full flex-wrap justify-start md:order-none md:w-auto"
            >
              <TabsTrigger value="automations">{localize('com_ui_automations')}</TabsTrigger>
              <TabsTrigger value="activity">{localize('com_ui_events_activity')}</TabsTrigger>
              {setup && (
                <TabsTrigger value="connections">
                  {localize('com_ui_events_connections')}
                </TabsTrigger>
              )}
              {manage && (
                <TabsTrigger value="all">{localize('com_ui_automations_all_activity')}</TabsTrigger>
              )}
            </TabsList>
            <div className="ms-auto flex shrink-0 items-center gap-2">
              <Create agents={pickable} onSchedule={() => openSchedule(NEW_SCHEDULE)} />
            </div>
          </div>
        </header>
        <div className="flex w-full flex-1 flex-col px-4 pt-3 pb-10 md:px-6 md:pt-4">
          <p className="text-text-secondary mb-4 max-w-3xl text-sm text-pretty">
            {localize('com_ui_automations_description')}
          </p>
          <TabsContent value="automations" flush>
            <Automations
              focus={focus}
              trigger={params.get('trigger') ?? undefined}
              nameOf={nameOf}
              canSchedules={canSchedules}
              canEvents={canEvents}
              canChangeEvents={canChangeEvents}
              onEditSchedule={openSchedule}
            />
          </TabsContent>
          <TabsContent value="activity" flush>
            {focus != null ? (
              <Panel>
                <ActivityList id={focus} />
              </Panel>
            ) : (
              <Activity
                schedules={schedules}
                history={history}
                canSchedules={canSchedules}
                canEvents={canEvents}
                nameOf={nameOf}
              />
            )}
          </TabsContent>
          {setup && (
            <TabsContent value="connections" flush>
              <Setup access={access} hour12={hour12} />
            </TabsContent>
          )}
          {manage && (
            <TabsContent value="all" flush>
              <Panel title={localize('com_ui_automations_all_activity')}>
                <p className="text-text-secondary mb-2 text-sm">
                  {localize('com_ui_automations_all_activity_note')}
                </p>
                <ActivityFeed scope="tenant" nameOf={nameOf} />
              </Panel>
            </TabsContent>
          )}
        </div>
      </Tabs>
    </main>
  );
}
