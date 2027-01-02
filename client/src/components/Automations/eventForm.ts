import { useCallback, useMemo, useRef, useState } from 'react';
import isEqual from 'lodash/isEqual';
import {
  AGENT_EVENT_TYPES,
  SUBSCRIPTION_SHAPES,
  SUBSCRIPTION_WINDOW_MAX_MS,
  refusedPlaceholders,
  subscriptionActors,
  subscriptionFilterKeys,
  supportsGroupWindow,
} from 'librechat-data-provider';
import type {
  AgentEventType,
  CodeWorkspaceSelection,
  ConnectionChoice,
  ConnectionProvider,
  Subscription,
  SubscriptionAction,
  SubscriptionActors,
  SubscriptionFilterKey,
  SubscriptionFilters,
  SubscriptionGroup,
  SubscriptionGroupBy,
  SubscriptionShape,
  SubscriptionWhen,
  SubscriptionWindow,
} from 'librechat-data-provider';
import type { LocalizeFunction } from '~/common';
import type { TranslationKeys } from '~/hooks';
import {
  useEventGrant,
  useEventOffer,
  useEventRuleLimit,
  useEventSubscriptionMutations,
} from '~/data-provider/Events';
import {
  actorLabels,
  eventErrorMessage,
  eventLabels,
  groupWords,
} from '~/components/SidePanel/Agents/Events/labels';
import { draftFrom, whenFrom } from '~/components/SidePanel/Agents/Events/Conditions';
import { useConnectionText } from '~/components/Events/Provider';
import { useGrantChoice } from '~/components/MCP/GrantTools';
import { splitRepositories } from './repositories';
import { useProjectsAccess } from '~/hooks/Roles';
import { useLiveAnnouncer } from '~/Providers';
import { useLocalize } from '~/hooks';

/**
 * What the editor offers where the server does not say what a connection's subscriptions may
 * set: a repository host's settings.
 */
export const ASSUMED: SubscriptionShape = {
  filters: ['repositories', 'branches', 'labels'],
  actors: [...subscriptionActors],
  bots: true,
  window: true,
  watch: true,
};

/** The text of every filter field, rendered or not. */
export type FilterText = Record<SubscriptionFilterKey, string>;

const list = (text: string): string[] =>
  text
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

const shown = (values?: string[]) => values?.join(', ') ?? '';

/**
 * The filters the fields stand for. Only the dimensions in `rendered` are read from their
 * fields; every other dimension the subscription stores is kept as it is, so a save never
 * drops a filter the editor does not show. A field the owner left as it was keeps the stored
 * list unchanged too, so a value that holds a comma is not split by a save that never touched
 * it.
 */
export function filtersFrom(
  text: Partial<FilterText>,
  rendered: readonly SubscriptionFilterKey[],
  stored?: SubscriptionFilters,
): SubscriptionFilters | null {
  const filters: SubscriptionFilters = {};
  for (const key of subscriptionFilterKeys) {
    const kept = stored?.[key];
    if (!rendered.includes(key)) {
      if (kept?.length) filters[key] = kept;
      continue;
    }
    const field = text[key] ?? '';
    const values = kept && field === shown(kept) ? kept : list(field);
    if (values.length) filters[key] = values;
  }
  return Object.keys(filters).length ? filters : null;
}

function withRepos(base: SubscriptionFilters | null, next: string[]): SubscriptionFilters | null {
  if (next.length > 0) return { ...base, repositories: next };
  if (!base?.repositories) return base;
  const { repositories: _drop, ...rest } = base;
  return Object.keys(rest).length ? rest : null;
}

/** A stored window as its field shows it, in seconds: 1500 ms reads `1.5`. */
export const seconds = (stored?: SubscriptionWindow) =>
  stored == null ? '' : String(stored.ms / 1000);

/**
 * The window a seconds field stands for: `null` for an empty field, which leaves the
 * deployment's setting to apply, and `undefined` for anything that is not a number of seconds
 * that comes to whole milliseconds, from 0 to the longest a subscription may wait.
 */
export function windowFrom(
  text: string,
  stored?: SubscriptionWindow,
): SubscriptionWindow | null | undefined {
  if (text === seconds(stored)) return stored ?? null;
  const trimmed = text.trim();
  if (trimmed === '') return null;
  const match = /^(\d{0,6})(?:\.(\d+))?$/.exec(trimmed);
  if (match == null) return undefined;
  const [, whole, decimals = ''] = match;
  const fraction = decimals.replace(/0+$/, '');
  if (fraction.length > 3) return undefined;
  const ms = Number(whole || '0') * 1000 + Number(fraction.padEnd(3, '0'));
  return ms <= SUBSCRIPTION_WINDOW_MAX_MS ? { ms } : undefined;
}

/**
 * The actor rules the editor offers: those the deployment can decide, in their usual order,
 * and the one the subscription stores even where it cannot.
 */
export function offeredRules(
  decided: readonly SubscriptionActors[] | undefined,
  stored?: SubscriptionActors,
): SubscriptionActors[] {
  return subscriptionActors.filter(
    (rule) => decided == null || decided.includes(rule) || rule === stored,
  );
}

/** The rule a new subscription starts on: write access, or the first one offered. */
export function firstRule(accepted: readonly SubscriptionActors[] | undefined): SubscriptionActors {
  return accepted == null || accepted.includes('write') ? 'write' : (accepted[0] ?? 'write');
}

/**
 * The actor rules a connection's subscriptions accept, held to those the deployment can
 * decide where it says which; every rule the connection accepts where it does not.
 */
export function acceptedRules(
  shape: SubscriptionShape,
  decided: readonly SubscriptionActors[] | undefined,
): SubscriptionActors[] {
  return decided == null ? shape.actors : shape.actors.filter((rule) => decided.includes(rule));
}

export type EventFields = Pick<Subscription, 'events' | 'prompt' | 'actors' | 'bots' | 'watch'> & {
  filters: SubscriptionFilters | null;
  window: SubscriptionWindow | null;
  codeWorkspaces?: CodeWorkspaceSelection[] | null;
  chatProjectId?: string | null;
  when: SubscriptionWhen | null;
  group?: SubscriptionGroup | null;
  after?: SubscriptionAction[] | null;
};

/** Whether a subscription's actions post its runs' answers back. */
export const replying = (after?: readonly SubscriptionAction[] | null): boolean =>
  after?.some((action) => action.kind === 'reply') === true;

/**
 * The actions a save stands for: replying or not, beside any other action stored, which the
 * editor does not show and keeps. `undefined` where the server offers no reply.
 */
export function afterFrom(
  offered: boolean | undefined,
  reply: boolean,
  subscription?: Pick<Subscription, 'after'>,
): SubscriptionAction[] | null | undefined {
  if (offered !== true) return undefined;
  if (subscription && reply === replying(subscription.after)) return subscription.after;
  const kept = (subscription?.after ?? []).filter((action) => action.kind !== 'reply');
  const actions: SubscriptionAction[] = reply ? [...kept, { kind: 'reply' }] : kept;
  return actions.length > 0 ? actions : null;
}

/**
 * How a subscription's runs are grouped before the owner picks.
 */
export function groupedBy(
  offered: readonly SubscriptionGroupBy[],
  subscription?: Pick<Subscription, 'group'>,
): SubscriptionGroupBy {
  if (subscription == null) return offered[0] ?? 'event';
  return subscription.group?.by ?? 'event';
}

/**
 * The grouping a save stands for, or `undefined` where the server offers none.
 */
export function groupFrom(
  offered: readonly SubscriptionGroupBy[] | undefined,
  picked: SubscriptionGroupBy | undefined,
  only: boolean,
  subscription?: Pick<Subscription, 'group'>,
): SubscriptionGroup | undefined {
  if (offered == null || offered.length === 0) return undefined;
  const preferred = picked ?? groupedBy(offered, subscription);
  const by = subscription == null && !offered.includes(preferred) ? offered[0] : preferred;
  return only ? { by, only: true } : { by };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const ordered = (filters?: SubscriptionFilters | null) =>
  filters == null
    ? null
    : Object.fromEntries(
        subscriptionFilterKeys.flatMap((key) => (filters[key] ? [[key, filters[key]]] : [])),
      );

const canonical = (when?: SubscriptionWhen | null) =>
  when == null
    ? null
    : {
        match: when.match,
        rules: when.rules
          .map(({ field, op, value }) => JSON.stringify([field, op, value ?? null]))
          .sort(),
      };

/** The fields an edit changes, or `null` when it changes none. */
export function changes(current: Subscription, next: EventFields): Partial<EventFields> | null {
  const patch: Partial<EventFields> = {};
  if (!same([...current.events].sort(), [...next.events].sort())) patch.events = next.events;
  if (current.prompt !== next.prompt) patch.prompt = next.prompt;
  if (current.actors !== next.actors) patch.actors = next.actors;
  if (current.bots !== next.bots) patch.bots = next.bots;
  if (current.watch !== next.watch) patch.watch = next.watch;
  if (!same(ordered(current.filters), ordered(next.filters))) patch.filters = next.filters;
  if (!isEqual(current.window ?? null, next.window)) patch.window = next.window;
  if (next.codeWorkspaces !== undefined && !same(current.codeWorkspaces, next.codeWorkspaces)) {
    patch.codeWorkspaces = next.codeWorkspaces;
  }
  if (next.chatProjectId !== undefined && (current.chatProjectId ?? null) !== next.chatProjectId) {
    patch.chatProjectId = next.chatProjectId;
  }
  if (!same(canonical(current.when), canonical(next.when))) patch.when = next.when;
  const grouped = current.group ?? { by: 'event' };
  if (
    next.group &&
    (grouped.by !== next.group.by || Boolean(grouped.only) !== Boolean(next.group.only))
  )
    patch.group = next.group;
  if (next.after !== undefined && !same(current.after ?? null, next.after))
    patch.after = next.after;
  return Object.keys(patch).length ? patch : null;
}

export function replyNote(offered: boolean, across: boolean): TranslationKeys {
  if (!offered) return 'com_ui_events_reply_unavailable';
  return across ? 'com_ui_events_reply_group_window' : 'com_ui_events_reply_note';
}

/** What stands under "only add to chats that already follow it", where something needs saying. */
export function followOnlyNote({
  followable,
  only,
  watch,
  agentEntry,
}: {
  followable: boolean;
  only: boolean;
  watch: boolean;
  agentEntry: boolean;
}): TranslationKeys | undefined {
  if (!followable) {
    return only ? 'com_ui_events_group_only_stuck' : 'com_ui_events_group_only_unavailable';
  }
  if (only) return watch ? undefined : 'com_ui_events_group_only_watch_off';
  return agentEntry ? 'com_ui_events_group_only_off_note' : undefined;
}

export function eventLabelOf(type: string, localize: LocalizeFunction): string {
  return type in eventLabels ? localize(eventLabels[type as AgentEventType]) : type;
}

/** Concise summary line for the collapsed Conditions disclosure in the side panel. */
export function conditionsSummary({
  actors,
  ruleCount,
  filterCount,
  localize,
}: {
  actors: SubscriptionActors;
  ruleCount: number;
  filterCount: number;
  localize: LocalizeFunction;
}): string {
  const parts: string[] = [localize(actorLabels[actors])];
  if (ruleCount > 0) {
    parts.push(
      localize(
        ruleCount === 1
          ? 'com_ui_automations_conditions_rules_one'
          : 'com_ui_automations_conditions_rules_other',
        { count: ruleCount },
      ),
    );
  }
  if (filterCount > 0) {
    parts.push(
      localize(
        filterCount === 1
          ? 'com_ui_automations_conditions_filters_one'
          : 'com_ui_automations_conditions_filters_other',
        { count: filterCount },
      ),
    );
  }
  if (ruleCount === 0 && filterCount === 0) {
    parts.push(localize('com_ui_automations_conditions_none'));
  }
  return parts.join(', ');
}

export interface UseEventFormArgs {
  page?: boolean;
  /** Stored subscription when editing, or undefined when creating. */
  subscription?: Subscription;
  /** Live subscription from query cache (for current revision/enabled state). */
  live?: Subscription;
  /** Optional provider preset when creating from the Create menu. */
  initialProvider?: ConnectionProvider;
  /** Optional agent preset when creating from Agent Builder or an agent filter. */
  initialAgentId?: string;
  /** Available connections the viewer may subscribe through. */
  connections: readonly ConnectionChoice[];
  /** Actor rules this deployment can decide. */
  decided?: readonly SubscriptionActors[];
  /** Whether the server fills in `{{field}}` placeholders. */
  placeholders: boolean;
  /** Optional server-provided condition rule limit (avoids a duplicate per-agent query). */
  ruleLimit?: number;
  /** Called once create or update succeeds. */
  onDone: (saved: Subscription) => void;
  /** Called if a submit fails so pending leave callbacks are cleared. */
  onFailed?: () => void;
}

/**
 * Shared state, validation, diffing, and mutations for both the side-panel and full-page
 * event subscription editors.
 */
export function useEventForm({
  page = false,
  subscription,
  live,
  initialProvider,
  initialAgentId,
  connections,
  decided,
  placeholders,
  ruleLimit,
  onDone,
  onFailed,
}: UseEventFormArgs) {
  const localize = useLocalize();
  const { announcePolite, announceAssertive } = useLiveAnnouncer();
  const connectionText = useConnectionText();
  const { canUse: canUseProjects } = useProjectsAccess();

  const [toggled, setToggled] = useState<Subscription | undefined>();
  /** Put `live` last so a refreshed query wins equal-revision ties (e.g. auto-suspension without a revision bump). */
  const current = [subscription, toggled, live]
    .filter((entry): entry is Subscription => entry != null)
    .reduce<
      Subscription | undefined
    >((best, entry) => (best == null || entry.revision >= best.revision ? entry : best), undefined);
  const isNew = subscription == null;

  const replacing = current?.connectionRemoved === true;
  const availableConnections = useMemo(() => {
    if (replacing && !current.events.every((event) => event.startsWith('github.'))) return [];
    if (replacing)
      return connections.filter((item) => item.kind === 'github_token' && item.status === 'active');
    if (!isNew || initialProvider == null) {
      return connections;
    }
    const matching = connections.filter((choice) => choice.provider === initialProvider);
    return page || matching.length > 0 ? matching : connections;
  }, [isNew, initialProvider, connections, replacing, page, current]);

  const [initialAgent] = useState(() => subscription?.agentId ?? initialAgentId ?? '');
  const [initialConnection] = useState(() => {
    if (subscription?.connection != null) {
      return subscription.connection;
    }
    if (availableConnections.length === 1) {
      return availableConnections[0].id;
    }
    return '';
  });
  const [agentId, setAgentId] = useState(initialAgent);
  const [connection, setConnectionState] = useState(initialConnection);
  const [events, setEvents] = useState<string[]>(subscription?.events ?? []);
  const [prompt, setPrompt] = useState(subscription?.prompt ?? '');
  const [picked, setPicked] = useState<SubscriptionActors | undefined>(subscription?.actors);
  const [bots, setBots] = useState(subscription?.bots ?? false);
  const [watch, setWatch] = useState(subscription?.watch ?? false);
  const [wait, setWait] = useState(() => seconds(subscription?.window));
  const [across, setAcross] = useState(subscription?.window?.scope === 'group');
  const [workspaces, setWorkspaces] = useState<CodeWorkspaceSelection[] | null>(
    subscription?.codeWorkspaces ?? null,
  );
  const [syncedWorkspaces, setSyncedWorkspaces] = useState<CodeWorkspaceSelection[] | null>(
    subscription?.codeWorkspaces ?? null,
  );
  const [choosing, setChoosing] = useState(false);
  const [project, setProject] = useState<string | null>(subscription?.chatProjectId ?? null);
  const [conditions, setConditions] = useState(() => draftFrom(subscription?.when));
  const [by, setBy] = useState<SubscriptionGroupBy | undefined>();
  const [only, setOnly] = useState(subscription?.group?.only === true);
  const [reply, setReply] = useState(() => replying(subscription?.after));
  const [filters, setFilters] = useState<FilterText>(
    () =>
      Object.fromEntries(
        subscriptionFilterKeys.map((key) => [key, shown(subscription?.filters?.[key])]),
      ) as FilterText,
  );
  const [repos, setRepos] = useState<string[]>(() => subscription?.filters?.repositories ?? []);
  const [repoText, setRepoText] = useState('');
  const [repoError, setRepoError] = useState(false);
  const [repoRequiredError, setRepoRequiredError] = useState(false);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const latestRevisionRef = useRef<number>(subscription?.revision ?? 0);
  const stale = page && current != null && current.revision !== latestRevisionRef.current;

  const mutationAgentId = subscription?.agentId ?? (agentId || undefined);
  const { create, update } = useEventSubscriptionMutations(mutationAgentId);
  const { update: toggleUpdate } = useEventSubscriptionMutations(mutationAgentId);
  const queriedLimit = useEventRuleLimit(ruleLimit == null ? mutationAgentId : undefined);
  const limit = ruleLimit ?? queriedLimit;
  const mutation = isNew ? create : update;
  const toggling = toggleUpdate.isLoading;

  const choice = useMemo(
    () => connections.find((option) => option.id === connection),
    [connections, connection],
  );
  const inferred = subscription?.events[0]?.split('.')[0];
  const provider: ConnectionProvider =
    choice?.provider ??
    initialProvider ??
    (inferred === 'linear' || inferred === 'webhook' ? inferred : 'github');
  const shape = choice?.shape ?? (page && !choice ? SUBSCRIPTION_SHAPES[provider] : ASSUMED);
  const hasRepoField = provider === 'github' && shape.filters.includes('repositories');
  const hadRepositories = (subscription?.filters?.repositories?.length ?? 0) > 0;
  const following = current?.madeBy === 'agent' && current.group?.only === true;
  const requiresRepositories =
    !following && hasRepoField && (isNew || hadRepositories || choice?.kind === 'github_token');
  const pendingRepos = useMemo(
    () => (hasRepoField ? splitRepositories(repoText, repos) : { added: [], rejected: [] }),
    [hasRepoField, repoText, repos],
  );
  const effectiveRepos = useMemo(
    () => (pendingRepos.added.length > 0 ? [...repos, ...pendingRepos.added] : repos),
    [repos, pendingRepos.added],
  );
  const hasInvalidRepo = hasRepoField && pendingRepos.rejected.length > 0;
  const repoValues = useMemo(
    () => (hasRepoField ? effectiveRepos : list(filters.repositories)),
    [hasRepoField, effectiveRepos, filters.repositories],
  );

  const commitRepos = useCallback(
    (raw = repoText) => {
      const result = splitRepositories(raw, repos);
      if (result.added.length > 0) setRepos((prev) => [...prev, ...result.added]);
      setRepoText(result.rejected.join(', '));
      setRepoError(result.rejected.length > 0);
      return result;
    },
    [repoText, repos],
  );

  /** A name left in the field counts as it stands. Turning it into an entry here would move the
   *  fields below while the press that left this one is still going, and lose that press. */
  const checkRepos = () => setRepoError(hasInvalidRepo);

  const updateRepoText = useCallback(
    (next: string) => {
      if (
        next.length > repoText.length &&
        /[,\s]/.test(next) &&
        (/[,\s]$/.test(next) || next.length > repoText.length + 1)
      ) {
        commitRepos(next);
        return;
      }
      setRepoText(next);
      setRepoError(false);
    },
    [commitRepos, repoText.length],
  );

  const removeRepo = useCallback(
    (index: number) => {
      setRepos((prev) => {
        const next = prev.filter((_, i) => i !== index);
        if (requiresRepositories && next.length === 0) setRepoRequiredError(true);
        return next;
      });
    },
    [requiresRepositories],
  );
  const canSelectProject = shape.projectSelection === true && canUseProjects;
  const offersProject = canSelectProject || subscription?.chatProjectId != null;

  const setConnection = useCallback(
    (nextId: string) => {
      setConnectionState(nextId);
      setRepoRequiredError(false);
      const nextChoice = connections.find((option) => option.id === nextId);
      const nextProvider = nextChoice?.provider;
      if (nextProvider != null) {
        setEvents((prev) => prev.filter((type) => type.startsWith(`${nextProvider}.`)));
      }
    },
    [connections],
  );

  const offeredEvents = useMemo(() => {
    const known = AGENT_EVENT_TYPES.filter((type) => type.startsWith(`${provider}.`));
    const extras = (subscription?.events ?? []).filter(
      (type) => !(known as readonly string[]).includes(type),
    );
    return [...known, ...extras];
  }, [provider, subscription?.events]);

  const connectionItems = useMemo(
    () =>
      availableConnections.map((option) => ({
        label: connectionText(option),
        value: option.id,
        provider: option.provider,
      })),
    [availableConnections, connectionText],
  );

  const accepted = acceptedRules(shape, decided);
  const rules = offeredRules(accepted, subscription?.actors);
  const actors = picked != null && rules.includes(picked) ? picked : firstRule(accepted);
  const undecided = decided != null && !decided.includes(actors);

  const interval = shape.window
    ? windowFrom(wait, subscription?.window)
    : (subscription?.window ?? null);
  const refused = placeholders && refusedPlaceholders(prompt, provider).length > 0;
  const conditional = shape.conditions === true;
  const when = conditional ? whenFrom(conditions, events) : (subscription?.when ?? null);

  const groups = shape.groups;
  /** No chat can follow this connection's events, so the tick is offered only to take it away
   *  from a subscription saved with it, and one made on another connection is not saved. */
  const onlyOffered = shape.watch || subscription?.group?.only === true;
  const followOnly = only && onlyOffered;
  const group = groupFrom(groups, by, followOnly, subscription);
  const canGather = shape.groupWindow === true && supportsGroupWindow(group?.by);
  const groupWindow = canGather && across && interval != null && interval.ms > 0;
  const span: SubscriptionWindow | null | undefined = useMemo(
    () =>
      interval != null && shape.groupWindow === true
        ? { ms: interval.ms, ...(groupWindow && { scope: 'group' as const }) }
        : interval,
    [interval, shape.groupWindow, groupWindow],
  );
  const after = afterFrom(shape.reply, !groupWindow && reply, subscription);

  const nextFields: EventFields | null = useMemo(() => {
    if (span === undefined || when === undefined || hasInvalidRepo) {
      return null;
    }
    const baseFilters = filtersFrom(filters, shape.filters, subscription?.filters);
    return {
      events,
      prompt: prompt === subscription?.prompt ? prompt : prompt.trim(),
      actors,
      bots: shape.bots ? bots : (subscription?.bots ?? false),
      watch: shape.watch ? watch : (subscription?.watch ?? false),
      filters: hasRepoField ? withRepos(baseFilters, effectiveRepos) : baseFilters,
      window: span,
      ...(shape.codeWorkspaces === true && { codeWorkspaces: workspaces }),
      ...(offersProject && { chatProjectId: project }),
      when,
      group,
      after,
    };
  }, [
    events,
    prompt,
    actors,
    shape.bots,
    shape.watch,
    shape.filters,
    shape.codeWorkspaces,
    bots,
    watch,
    filters,
    hasRepoField,
    hasInvalidRepo,
    effectiveRepos,
    span,
    workspaces,
    offersProject,
    project,
    when,
    group,
    after,
    subscription,
  ]);

  const baseline = useMemo(
    () =>
      subscription == null
        ? undefined
        : { ...subscription, codeWorkspaces: syncedWorkspaces ?? undefined },
    [subscription, syncedWorkspaces],
  );

  const patch = useMemo(() => {
    if (baseline == null || nextFields == null) return null;
    const fields = changes(baseline, nextFields);
    return replacing && connection !== baseline.connection
      ? { ...fields, replacement: connection }
      : fields;
  }, [baseline, nextFields, replacing, connection]);

  const hasFilterInput = useMemo(
    () =>
      (hasRepoField && (effectiveRepos.length > 0 || repoText.trim() !== '')) ||
      shape.filters.some(
        (key) => (!hasRepoField || key !== 'repositories') && (filters[key] ?? '').trim() !== '',
      ),
    [hasRepoField, effectiveRepos.length, repoText, shape.filters, filters],
  );

  /** What a new trigger's runs may use, none of the agent's tools until the owner ticks some. */
  const offer = useEventOffer(agentId, isNew);
  const tools = useGrantChoice(offer.data, true);
  const resetTools = tools.reset;
  const pickAgent = (next: string) => {
    if (next === agentId) return;
    // A choice made for one agent is never carried to the next.
    resetTools();
    setAgentId(next);
  };
  /** A draft for a source that takes no workspaces keeps none it picked for another. */
  const roots = shape.codeWorkspaces === true ? workspaces : null;
  /**
   * What a create allows its tools from, if it allows any. One that names workspaces does not:
   * those are allowed in Tool access after.
   */
  const allowing = isNew && roots == null && tools.some ? offer.data?.offer : undefined;

  const isDirty = useMemo(() => {
    if (subscription != null) {
      if (nextFields == null) {
        // Invalid draft input (invalid window or incomplete condition) is still dirty.
        return true;
      }
      return patch != null;
    }
    return (
      agentId !== initialAgent ||
      connection !== initialConnection ||
      events.length > 0 ||
      prompt.trim() !== '' ||
      hasFilterInput ||
      conditions.rules.length > 0 ||
      wait.trim() !== '' ||
      bots ||
      watch ||
      project != null ||
      workspaces != null ||
      reply ||
      followOnly ||
      picked != null ||
      by != null ||
      (offer.data != null && !tools.pristine)
    );
  }, [
    subscription,
    nextFields,
    patch,
    agentId,
    initialAgent,
    connection,
    initialConnection,
    events.length,
    prompt,
    hasFilterInput,
    conditions.rules.length,
    wait,
    bots,
    watch,
    project,
    workspaces,
    reply,
    followOnly,
    picked,
    by,
    offer.data,
    tools.pristine,
  ]);

  const needsRepository = requiresRepositories && repoValues.length === 0;
  const repoMissing = needsRepository && repoRequiredError;
  const allRepositories =
    !isNew &&
    !hadRepositories &&
    !following &&
    !followOnly &&
    hasRepoField &&
    !needsRepository &&
    repoValues.length === 0;
  const valid =
    !stale &&
    !hasInvalidRepo &&
    !needsRepository &&
    (!page || !isNew || choice?.status === 'active') &&
    connection !== '' &&
    (!replacing || availableConnections.some((item) => item.id === connection)) &&
    agentId !== '' &&
    events.length > 0 &&
    prompt.trim() !== '' &&
    span !== undefined &&
    !refused &&
    when !== undefined &&
    !choosing;

  /** What this save renews of the tool access the trigger holds. New workspaces are allowed in
   * the Tool access dialog, where they are named, so a save that changes them renews nothing. */
  const grant = useEventGrant(subscription?.id ?? '', !isNew);
  // A server from before tools were named one by one renews a whole-agent grant as it is, unlisted.
  const unnamed = grant.data?.offer?.everything === true && grant.data.everything;
  const renewing =
    patch?.codeWorkspaces === undefined && !unnamed ? grant.data?.renewal : undefined;
  /** Access that ended can be saved back with nothing else to change. */
  const lapsed = renewing != null && grant.data?.state !== 'active' && !grant.isFetching;
  // Until the access is read, a save would end it without the owner having been told, and a
  // create would make a trigger without the tools about to be shown.
  const reading = grant.isInitialLoading || (isNew && offer.isFetching);
  const canSubmit =
    valid && (isNew || isDirty || lapsed) && !reading && !mutation.isLoading && !toggling;

  const activeFilterCount = useMemo(
    () =>
      shape.filters.filter((key) => key !== 'repositories' && list(filters[key] ?? '').length > 0)
        .length,
    [shape.filters, filters],
  );
  const activeRuleCount = conditions.rules.length + conditions.kept.length;

  const conditionsSummaryText = useMemo(
    () =>
      conditionsSummary({
        actors,
        ruleCount: activeRuleCount,
        filterCount: activeFilterCount,
        localize,
      }),
    [actors, activeRuleCount, activeFilterCount, localize],
  );

  const hasDeliveryExtras =
    shape.codeWorkspaces === true ||
    shape.watch ||
    (groups != null && group != null) ||
    shape.window ||
    shape.reply != null;

  const deliverySummaryText = useMemo(() => {
    const parts: string[] = [];
    if (groups != null && group != null && groups.includes(group.by)) {
      parts.push(localize(groupWords(group.by, provider).label));
    }
    if (shape.reply === true && !groupWindow && reply) {
      parts.push(localize('com_ui_events_reply'));
    }
    if (shape.window && interval != null && interval.ms > 0) {
      parts.push(`${interval.ms / 1000}s`);
    }
    if (shape.watch && watch) {
      parts.push(localize('com_ui_events_allow_watch'));
    }
    return parts.join(' · ');
  }, [
    groups,
    group,
    provider,
    shape.reply,
    shape.window,
    shape.watch,
    groupWindow,
    reply,
    interval,
    watch,
    localize,
  ]);

  const submit = useCallback(() => {
    if (hasRepoField && repoText.trim() !== '') {
      const result = commitRepos(repoText);
      if (result.rejected.length > 0) {
        onFailed?.();
        return;
      }
    }
    if (!valid || nextFields == null || reading || mutation.isLoading || toggling) {
      if (needsRepository) setRepoRequiredError(true);
      onFailed?.();
      return;
    }
    if (subscription != null) {
      if (patch == null && !lapsed) {
        onDone(current ?? subscription);
        return;
      }
      update.mutate(
        {
          id: subscription.id,
          agentId: subscription.agentId,
          payload: {
            ...patch,
            expectedRevision: latestRevisionRef.current,
            ...(renewing != null &&
              grant.data?.offer != null &&
              grant.data.revision != null && {
                authorization: {
                  offerDigest: grant.data.offer.digest,
                  expectedRevision: grant.data.revision,
                },
              }),
          },
        },
        {
          onSuccess: (saved) => {
            latestRevisionRef.current = saved.revision;
            onDone(saved);
          },
          onError: () => onFailed?.(),
        },
      );
      return;
    }
    create.mutate(
      {
        events: nextFields.events,
        prompt: nextFields.prompt,
        actors: nextFields.actors,
        bots: nextFields.bots,
        watch: nextFields.watch,
        connection,
        agentId,
        ...(nextFields.filters && { filters: nextFields.filters }),
        ...(span && { window: span }),
        ...(roots != null && { codeWorkspaces: roots }),
        ...(offersProject && project != null && { chatProjectId: project }),
        ...(when && { when }),
        ...(group != null && { group }),
        ...(after != null && { after }),
        ...(allowing && {
          authorization: {
            offerDigest: allowing.digest,
            lifetimeHours: allowing.maxLifetimeHours,
            ...tools.request,
          },
        }),
      },
      {
        onSuccess: (saved) => onDone(saved),
        onError: () => onFailed?.(),
      },
    );
  }, [
    hasRepoField,
    repoText,
    commitRepos,
    needsRepository,
    valid,
    nextFields,
    mutation.isLoading,
    toggling,
    subscription,
    patch,
    lapsed,
    renewing,
    grant.data,
    reading,
    allowing,
    tools,
    current,
    update,
    create,
    connection,
    agentId,
    span,
    roots,
    offersProject,
    project,
    when,
    group,
    after,
    onDone,
    onFailed,
  ]);

  const toggleEnabled = useCallback(
    (nextEnabled: boolean) => {
      if (current == null || isNew || toggling || mutation.isLoading) {
        return;
      }
      setToggleError(null);
      const label = current.events.map((type) => eventLabelOf(type, localize)).join(', ');
      const expectedRevision = current.revision ?? latestRevisionRef.current;
      toggleUpdate.mutate(
        {
          id: current.id,
          agentId: current.agentId,
          payload: { enabled: nextEnabled, expectedRevision },
        },
        {
          onSuccess: (saved) => {
            setToggled(saved);
            if (latestRevisionRef.current === expectedRevision) {
              latestRevisionRef.current = saved.revision;
            }
            announcePolite({
              message: localize(
                nextEnabled ? 'com_ui_automations_turned_on' : 'com_ui_automations_turned_off',
                { 0: label },
              ),
            });
          },
          onError: (error) => {
            const message = eventErrorMessage(error, localize);
            setToggleError(message);
            announceAssertive({ message });
          },
        },
      );
    },
    [
      current,
      isNew,
      toggling,
      mutation.isLoading,
      toggleUpdate,
      localize,
      announcePolite,
      announceAssertive,
    ],
  );

  const dismissSaveError = useCallback(() => {
    mutation.reset();
  }, [mutation]);

  const clearToggleError = useCallback(() => {
    setToggleError(null);
  }, []);

  /** Reconciles workspaces and revision after this editor's Tool access dialog persists changes. */
  const syncWorkspaces = useCallback(
    (updated: Subscription, previousRevision: number) => {
      const nextWorkspaces = updated.codeWorkspaces ?? null;
      setToggled(updated);
      setSyncedWorkspaces(nextWorkspaces);
      setWorkspaces((prev) => (isEqual(prev, syncedWorkspaces) ? nextWorkspaces : prev));
      if (latestRevisionRef.current === previousRevision) {
        latestRevisionRef.current = updated.revision;
      }
    },
    [syncedWorkspaces],
  );

  return {
    stale,
    hasRepoField,
    needsRepository,
    repoMissing,
    allRepositories,
    isNew,
    replacing,
    current,
    agentId,
    setAgentId: pickAgent,
    connection,
    setConnection,
    choice,
    provider,
    shape,
    connectionItems,
    offeredEvents,
    events,
    setEvents,
    prompt,
    setPrompt,
    actors,
    rules,
    undecided,
    hasFilters:
      activeRuleCount > 0 ||
      undecided ||
      actors !== firstRule(accepted) ||
      bots ||
      shape.filters.some((key) => key !== 'repositories' && filters[key]?.trim()),
    setPicked,
    bots,
    setBots,
    watch,
    setWatch,
    wait,
    setWait,
    interval,
    across,
    setAcross,
    canGather,
    groupWindow,
    workspaces,
    roots,
    setWorkspaces,
    choosing,
    setChoosing,
    project,
    setProject,
    canUseProjects,
    canSelectProject,
    offersProject,
    conditional,
    conditions,
    setConditions,
    limit,
    groups,
    group,
    setBy,
    only: followOnly,
    onlyOffered,
    setOnly,
    reply,
    setReply,
    filters,
    setFilters,
    repositories: repos,
    repoText,
    repoError: hasInvalidRepo && repoError,
    setRepoText: updateRepoText,
    commitRepos,
    checkRepos,
    removeRepo,
    refused,
    valid,
    isDirty,
    canSubmit,
    grant,
    renewing,
    offer,
    tools,
    allowing,
    /** There may be tools to choose: an agent is picked, and is not known to have none. */
    picksTools: isNew && agentId !== '' && (offer.data == null || offer.data.offer != null),
    isSaving: mutation.isLoading,
    saveError: mutation.isError ? eventErrorMessage(mutation.error, localize) : null,
    dismissSaveError,
    toggling,
    toggleError,
    clearToggleError,
    syncWorkspaces,
    toggleEnabled,
    submit,
    conditionsSummaryText,
    hasDeliveryExtras,
    deliverySummaryText,
    hasConditionsError: when === undefined,
    hasDeliveryError: interval === undefined,
  };
}
