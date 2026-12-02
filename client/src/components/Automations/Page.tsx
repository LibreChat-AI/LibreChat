import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import {
  Tabs,
  Alert,
  Button,
  Spinner,
  TabsList,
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
import { sourceLabels } from '~/components/Events/Provider';
import Connections from '~/components/Events/Connections';
import useAgentsMap from '~/hooks/Agents/useAgentsMap';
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
    <p role="status" className="text-text-secondary flex items-center gap-2 text-sm">
      <Spinner className="size-4" />
      <span>{localize('com_ui_loading')}</span>
    </p>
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
  pickable,
  canSchedules,
  canEvents,
  canChangeEvents,
}: {
  focus?: string;
  /** The trigger the list opens on, from the address, such as `schedule`. */
  trigger?: string;
  nameOf: (agentId: string) => string | undefined;
  /** Every agent the caller can reach, for a new automation: not only those with one already. */
  pickable: { id: string; name: string }[];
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
      <div className="flex flex-wrap items-center gap-2">
        <Create agents={pickable} />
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
      {/* The toolbar stays while the list loads: a control mounted only once it has loaded
          would read the schedules again on mounting, and a failed read would loop back to
          loading instead of saying it failed. */}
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
          {!failed && agents.length === 0 && (
            <p className="text-text-secondary text-sm">{localize('com_ui_automations_empty')}</p>
          )}
          {!failed && agents.length > 0 && shownAgents.length === 0 && (
            <p className="text-text-secondary text-sm">
              {localize('com_ui_automations_none_match')}
            </p>
          )}
          {shownAgents.length > 0 &&
            shownAgents.map((agentId) => (
              <section key={agentId} aria-labelledby={`automations-agent-${agentId}`}>
                <h2
                  id={`automations-agent-${agentId}`}
                  className="text-text-primary mb-1 text-sm font-semibold"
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
    <ActivityFeed
      scope="mine"
      nameOf={nameOf}
      enabled={canEvents}
      extra={scheduleRuns}
      more={canSchedules ? history : undefined}
    />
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
    <div className="flex flex-col gap-6">
      <Connections access={access.data} />
      <Sources access={access.data} />
      <Letters access={access.data} hour12={hour12} />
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
  const localize = useLocalize();
  const hour12 = useClockFormat();
  const { isAuthenticated } = useAuthContext();
  const [params, setParams] = useSearchParams();
  const { data: startupConfig } = useGetStartupConfig();
  const mayUseSchedules = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.USE,
  });
  // The permission defaults to granted; whether the deployment runs schedules is its own switch.
  const canSchedules = mayUseSchedules && schedulesEnabled(startupConfig?.interface?.schedules);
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

  return (
    <Tabs
      value={tab}
      onValueChange={(value) => setParams(value === 'automations' ? {} : { tab: value })}
    >
      <TabsList aria-label={localize('com_ui_automations')} className="flex-wrap">
        <TabsTrigger value="automations">{localize('com_ui_automations')}</TabsTrigger>
        <TabsTrigger value="activity">{localize('com_ui_events_activity')}</TabsTrigger>
        {setup && (
          <TabsTrigger value="connections">{localize('com_ui_events_connections')}</TabsTrigger>
        )}
        {manage && (
          <TabsTrigger value="all">{localize('com_ui_automations_all_activity')}</TabsTrigger>
        )}
      </TabsList>
      <TabsContent value="automations">
        <Automations
          focus={focus}
          trigger={params.get('trigger') ?? undefined}
          nameOf={nameOf}
          pickable={pickable}
          canSchedules={canSchedules}
          canEvents={canEvents}
          canChangeEvents={canChangeEvents}
        />
      </TabsContent>
      <TabsContent value="activity">
        {focus != null ? (
          <ActivityList id={focus} />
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
        <TabsContent value="connections">
          <Setup access={access} hour12={hour12} />
        </TabsContent>
      )}
      {manage && (
        <TabsContent value="all">
          <p className="text-text-secondary mb-2 text-sm">
            {localize('com_ui_automations_all_activity_note')}
          </p>
          <ActivityFeed scope="tenant" nameOf={nameOf} />
        </TabsContent>
      )}
    </Tabs>
  );
}
