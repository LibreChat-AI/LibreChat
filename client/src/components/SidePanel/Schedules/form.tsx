import { useMemo, useRef, useState } from 'react';
import { v4 } from 'uuid';
import { Folder } from 'lucide-react';
import { useForm } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { useToastContext } from '@librechat/client';
import {
  ONCE_MAX_DAYS,
  isOnceCadence,
  PermissionBits,
  nextRunInstants,
  scheduleFrequencies,
  isValidCronExpression,
  cadenceIntervalMinutes,
} from 'librechat-data-provider';
import type { TSchedule, TCreateSchedule } from 'librechat-data-provider';
import type { ScheduleEnds, ScheduleFormValues } from './values';
import type { Authorization } from './Authorize';
import {
  useProjectQuery,
  useListAgentsQuery,
  useSchedulesQuery,
  useCreateScheduleMutation,
  useUpdateScheduleMutation,
} from '~/data-provider';
import {
  buildBounds,
  buildCadence,
  DEFAULT_MAX_RUNS,
  FREQUENCY_LABELS,
  getDefaultValues,
  PREVIEW_RUN_COUNT,
} from './values';
import {
  useScheduleMCPOfferRefresh,
  useScheduleMCPConsentMutations,
} from '~/data-provider/Schedules/consent';
import {
  describeSchedule,
  resolveLocalTimezone,
  buildTimezoneOptions,
  formatTimezoneOffset,
} from './cadence';
import {
  scheduleMCPErrorMessage,
  scheduleMCPErrorOutcomes,
  scheduleAuthorizationRejected,
} from './errors';
import { useLocalize, useClockFormat, useWeekStart, useProjectsAccess } from '~/hooks';
import { useChatProjectPicker } from './useScheduleProjects';
import useDrainPages from '~/hooks/Nav/useDrainPages';
import { renderAgentAvatar } from '~/utils/agents';
import { rotateWeekFrom } from '~/utils/clock';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Everything one schedule editor needs: the form, what it is validated against, what it
 * says about the cadence it holds, and how it saves. The page and the sidebar's dialog
 * both render this, so they cannot disagree about what may be saved.
 *
 * `onDone` runs after a save has landed, with what the server stored, or at once when
 * nothing was changed. `onFailed` runs when a submit is rejected by validation or the
 * request fails, so a close queued with it is dropped.
 */
export default function useScheduleForm({
  schedule,
  agentId,
  onDone,
  onFailed,
}: {
  schedule?: TSchedule;
  /** A new schedule's agent to start from, as when made from that agent's builder. */
  agentId?: string;
  onDone: (saved?: TSchedule) => void;
  onFailed?: () => void;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const { showToast } = useToastContext();
  const locale = i18n.language;
  const [mcpRecoveryOutcomes, setMCPRecoveryOutcomes] = useState<
    ReturnType<typeof scheduleMCPErrorOutcomes>
  >([]);

  const form = useForm<ScheduleFormValues>({
    defaultValues: getDefaultValues(schedule, agentId),
    mode: 'onChange',
  });
  const { control, watch, handleSubmit, formState } = form;
  const { dirtyFields } = formState;
  /** The revision the form defaults were built from, captured at the same instant.
   *  The `schedule` prop keeps refreshing while the editor is open (the schedules
   *  query polls), so fencing with the LIVE revision would stamp a freshly refreshed
   *  revision onto a cadence rebuilt from this stale snapshot, exactly the overwrite
   *  the fence exists to refuse. */
  const openedConfigRevision = useRef(schedule?.configRevision);
  /** The stored schedule as this editor last knew it: what it opened with, or what an update
   *  made outside the form (the Enabled switch) returned since. */
  const latest = useRef(schedule);
  /** Whether it runs, as last stored: the switch changes it outside the form. */
  const [enabled, setEnabled] = useState(schedule?.enabled === true);
  const frequency = watch('frequency');
  const hour = watch('hour');
  const minute = watch('minute');
  const daysOfWeek = watch('daysOfWeek');
  const expression = watch('expression');
  const date = watch('date');
  const [startDate, ends, endDate, maxRuns] = watch(['startDate', 'ends', 'endDate', 'maxRuns']);
  const timezone = watch('timezone');
  const selectedAgentId = watch('agent_id');
  const selectedProjectId = watch('chatProjectId');
  const targetConversationId = watch('targetConversationId');
  const selectedWorkspaces = watch('codeWorkspaces');
  /** Not named `hour12`: that is already the form's own 12-hour clock VALUE (1-12).
   *  This is the preference deciding whether a time is written with a meridiem. */
  const prefersMeridiem = useClockFormat();
  const weekStartsOn = useWeekStart();
  /** The day pills read in the user's own week order. Their VALUES are still the
   *  Sunday-first indices the cadence stores; only the presentation rotates. */
  const weekdayIndexes = useMemo(() => rotateWeekFrom(weekStartsOn), [weekStartsOn]);

  const { data: agents } = useListAgentsQuery(
    { requiredPermission: PermissionBits.VIEW },
    { select: (res) => res.data },
  );
  const agentItems = useMemo(
    () =>
      (agents ?? []).map((agent) => ({
        label: agent.name || agent.id,
        value: agent.id,
        icon: renderAgentAvatar(agent, { size: 'icon', showBorder: false }),
      })),
    [agents],
  );
  const agentNames = useMemo(
    () => Object.fromEntries((agents ?? []).map((agent) => [agent.id, agent.name || agent.id])),
    [agents],
  );

  /** Reads the SAME cached list query the panel already holds, so the editor needs no
   *  request of its own, and the form mirrors exactly the policy the write handler
   *  enforces rather than a second, client-side interpretation of the config. */
  const { data: schedulesData } = useSchedulesQuery();
  const pinnedProjectId = schedulesData?.limits.projectId;
  const minIntervalMinutes = schedulesData?.limits.minIntervalMinutes;
  const requireProject = schedulesData?.limits.requireProject === true;
  const fixed = schedule?.target === 'fixed';
  const canChooseTarget = schedule == null && schedulesData?.limits.fixed === true;
  const changeTargetScope = () => form.setValue('targetConversationId', '', { shouldDirty: true });
  const { canUse: canUseProjects } = useProjectsAccess();
  /** A role without Chat Projects gets no project choice; a pinned or required project is the
   *  operator's, so it still shows and the server still enforces it. */
  const showProjectField = canUseProjects || pinnedProjectId != null || requireProject;
  /**
   * Where consent is on, a schedule is authorized in the same step that creates it, and
   * again in the same step that edits it: an edit ends the grant it had.
   */
  const authorizes = schedulesData?.limits.mcpConsent === true;
  const supportsWorkspaces = schedulesData?.limits.codeWorkspaces === true;
  const changesRoots =
    (supportsWorkspaces || schedule?.codeWorkspaces != null) &&
    (dirtyFields.codeWorkspaces != null ||
      (schedule?.codeWorkspaces !== undefined && selectedAgentId !== schedule.agent_id));
  const proposedRoots = changesRoots ? selectedWorkspaces : undefined;
  const workspaceScope = JSON.stringify([selectedAgentId, proposedRoots]);
  const [confirmedScope, setConfirmedScope] = useState<string | null>(null);
  /** An older server sends the braces as written, so fields are offered only where it fills them. */
  const fillsFields = schedulesData?.limits.placeholders === true;
  const [authorization, setAuthorization] = useState<Authorization>({
    value: null,
    owed: false,
    unsaved: false,
  });
  const confirmation = JSON.stringify([workspaceScope, authorization.value]);
  const confirmsRoots = confirmedScope === confirmation;
  const {
    items: loadedProjectItems,
    namesById: projectNames,
    failure: projectsFailure,
    hasNextPage: hasMoreProjects,
    fetchNextPage: fetchMoreProjects,
    isFetchingNextPage: isFetchingMoreProjects,
    isError: isProjectsError,
    retry: retryProjects,
  } = useChatProjectPicker(true);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  useDrainPages({
    active: projectPickerOpen,
    hasNextPage: hasMoreProjects,
    isFetchingNextPage: isFetchingMoreProjects,
    isError: isProjectsError,
    fetchNextPage: fetchMoreProjects,
  });

  /** Clearing the scope needs a real OPTION, not just the placeholder: with only live
   *  projects in the list, a schedule that has one could never be set back to none, and
   *  the server's `chatProjectId: null` clearing path would be unreachable from the UI.
   *  Omitted when a project is mandatory, since there is nothing valid to select. */
  const projectItems = useMemo(
    () =>
      requireProject
        ? loadedProjectItems
        : [
            {
              label: localize('com_ui_schedule_project_none'),
              value: '',
              icon: <Folder className="text-text-secondary h-4 w-4" aria-hidden="true" />,
            },
            ...loadedProjectItems,
          ],
    [requireProject, loadedProjectItems, localize],
  );

  /** The stored (or pinned) project can sit outside the pages loaded so far, and the
   *  combobox renders its PLACEHOLDER for an unknown name, telling the owner a scoped
   *  schedule has no project. Read that one project directly instead. */
  const displayedProjectId = pinnedProjectId ?? (selectedProjectId || undefined);
  const isProjectPaged = displayedProjectId != null && projectNames.has(displayedProjectId);
  const { data: fetchedProject } = useProjectQuery(isProjectPaged ? undefined : displayedProjectId);
  const projectDisplayName = (projectId: string): string =>
    projectNames.get(projectId) ??
    (fetchedProject?._id === projectId ? fetchedProject.name : undefined) ??
    projectId;

  const isOnce = frequency === 'once';
  const wasOnce = schedule != null && isOnceCadence(schedule.cadence);
  /** An older server refuses a one-time schedule. */
  const offersOnce = schedulesData?.limits.once === true || wasOnce;
  /** An older server drops these without a word. */
  const { limits } = schedulesData ?? {};
  const canStart = !isOnce && (limits?.starts === true || schedule?.startsAt != null);
  const canEnd = !isOnce && (limits?.ends === true || schedule?.endsAt != null);
  const canCount = !isOnce && (limits?.starts === true || schedule?.maxRuns != null);
  const storedBoth = schedule?.endsAt != null && schedule.maxRuns != null;
  const endOptions = useMemo(
    () => [
      'never' as const,
      ...(canEnd ? (['date'] as const) : []),
      ...(canCount ? (['count'] as const) : []),
      ...(canEnd && canCount && storedBoth ? (['both'] as const) : []),
    ],
    [canEnd, canCount, storedBoth],
  );
  const changeEnds = (value: string) => {
    const next = endOptions.find((option) => option === value) ?? 'never';
    form.setValue('ends', next, { shouldDirty: true });
    if (next === 'count' && maxRuns == null) {
      form.setValue('maxRuns', DEFAULT_MAX_RUNS, { shouldDirty: true });
    }
  };
  const frequencyOptions = useMemo(
    () =>
      scheduleFrequencies
        .filter((value) => value !== 'once' || offersOnce)
        .map((value) => ({ value, label: localize(FREQUENCY_LABELS[value]) })),
    [localize, offersOnce],
  );

  const timezoneItems = useMemo(() => {
    const zones = buildTimezoneOptions(resolveLocalTimezone(), schedule?.timezone);
    return zones.map((zone) => {
      const offset = formatTimezoneOffset(zone, locale);
      return { value: zone, label: offset ? `${zone} (${offset})` : zone };
    });
  }, [schedule?.timezone, locale]);

  /** Idempotency key for the create being attempted. Held in a ref so every retry of
   *  the same intent reuses it, and rotated when the attempt SUCCEEDS or when the
   *  form content changes after a failed one (the server pins each key to the exact
   *  payload it first saw, so retrying edited content under the old key answers 409).
   *  `uuid` rather than `crypto.randomUUID`, which secure contexts gate: an HTTP/IP
   *  deployment would throw here and never open the editor. */
  const createRequestId = useRef(v4());
  /** Fingerprint of the payload the current key was last attempted with. */
  const lastAttemptedPayload = useRef<string | null>(null);

  const refreshOffer = useScheduleMCPOfferRefresh();
  const createSchedule = useCreateScheduleMutation({
    onSuccess: (created) => {
      setMCPRecoveryOutcomes([]);
      createRequestId.current = v4();
      lastAttemptedPayload.current = null;
      showToast({ message: localize('com_ui_schedule_created'), status: 'success' });
      onDone(created);
    },
    onError: (error) => {
      onFailed?.();
      setMCPRecoveryOutcomes(scheduleMCPErrorOutcomes(error));
      // What could be allowed changed under the owner's choice. The form stays open on the
      // new offer, with the ticks that still apply, so the next create is not turned down too.
      const rejected = scheduleAuthorizationRejected(error);
      if (rejected) refreshOffer();
      showToast({
        message:
          scheduleMCPErrorMessage(error, localize) ??
          localize(rejected ? 'com_ui_schedule_authorize_changed' : 'com_ui_error'),
        status: 'error',
      });
    },
  });

  const updated = (saved?: TSchedule) => {
    setMCPRecoveryOutcomes([]);
    showToast({ message: localize('com_ui_schedule_updated'), status: 'success' });
    onDone(saved);
  };
  const refused = (error: Error) => {
    onFailed?.();
    setMCPRecoveryOutcomes(scheduleMCPErrorOutcomes(error));
    const status = (error as { response?: { status?: number } } | undefined)?.response?.status;
    // As on create: the offer the choice was made from is not the one the server holds.
    const rejected = scheduleAuthorizationRejected(error);
    if (rejected) refreshOffer();
    const fallback = status === 409 ? 'com_ui_schedule_conflict' : 'com_ui_error';
    showToast({
      message:
        scheduleMCPErrorMessage(error, localize) ??
        localize(rejected ? 'com_ui_schedule_authorize_changed' : fallback),
      status: 'error',
    });
  };
  const updateSchedule = useUpdateScheduleMutation({ onSuccess: updated, onError: refused });
  /**
   * The schedule's own authorization step, for a save that changes what the schedule may use
   * and nothing else: an edit with no field is refused, and this is not an edit.
   */
  const { confirm: authorize } = useScheduleMCPConsentMutations(schedule?.id ?? '');

  const isLoading = createSchedule.isLoading || updateSchedule.isLoading || authorize.isLoading;
  const failed = createSchedule.isError || updateSchedule.isError || authorize.isError;
  const dismissFailure = () => {
    createSchedule.reset();
    updateSchedule.reset();
    authorize.reset();
  };

  /** Whether this submit carries a cadence at all: a pure rename does not, and the
   *  API only validates a cadence it actually receives. Only touched cadence
   *  CONTROLS count: a zone-only edit must not ship a cadence rebuilt from this
   *  form, which would overwrite stored fields it cannot represent (an
   *  API-created hourly cadence's nonzero hour, for one). */
  const cadenceTouched =
    dirtyFields.frequency === true ||
    dirtyFields.hour === true ||
    dirtyFields.minute === true ||
    dirtyFields.daysOfWeek != null ||
    dirtyFields.expression === true ||
    dirtyFields.date === true ||
    // The date and time shown are the zone's, so another zone makes them another moment.
    (isOnce && dirtyFields.timezone === true);
  /** Both days are the zone's, so another zone moves them. What `ends` does not name is not set. */
  const bounds = useMemo(
    () =>
      isOnce
        ? { startsAt: null, endsAt: null, maxRuns: null }
        : buildBounds({ startDate, ends, endDate, maxRuns, timezone }),
    [isOnce, startDate, ends, endDate, maxRuns, timezone],
  );
  const zoneTouched = dirtyFields.timezone === true;
  const startTouched =
    !isOnce && (dirtyFields.startDate === true || (zoneTouched && bounds.startsAt != null));
  const endTouched =
    !isOnce &&
    (dirtyFields.ends === true || dirtyFields.endDate === true
      ? bounds.endsAt != null || schedule?.endsAt != null
      : zoneTouched && bounds.endsAt != null);
  const countTouched =
    !isOnce &&
    (dirtyFields.ends === true || dirtyFields.maxRuns === true) &&
    bounds.maxRuns !== (schedule?.maxRuns ?? null);
  /** Whether this submit changes the schedule's TIMING. The zone alone re-times
   *  every occurrence (the server recomputes the next run and re-measures the
   *  interval floor against the effective cadence/zone pair), so the floor below
   *  validates it even though no cadence travels with it. */
  const timingTouched = cadenceTouched || startTouched || endTouched || countTouched || zoneTouched;

  const choice =
    !changesRoots || (confirmsRoots && authorization.scope === workspaceScope)
      ? authorization.value
      : null;
  const onSubmit = (values: ScheduleFormValues) => {
    /* The checks the form does not hold, such as a weekly cadence with no day, a cadence
       below the floor or an authorization still owed, decide here too: the save shortcut
       and Save from the leave prompt submit without the disabled button. */
    if (!canSubmit) {
      onFailed?.();
      return;
    }
    const cadence = buildCadence(values);
    if (cadence == null) {
      onFailed?.();
      return;
    }
    if (schedule) {
      // PATCH only the fields the user actually touched: submitting the whole form
      // snapshot silently overwrites fields another tab or session edited while this
      // editor sat open (the server's revision fence reads the CURRENT revision, so it
      // cannot catch a stale full-form write).
      const payload = {
        ...(dirtyFields.name ? { name: values.name.trim() } : {}),
        ...(dirtyFields.prompt ? { prompt: values.prompt.trim() } : {}),
        ...(dirtyFields.agent_id ? { agent_id: values.agent_id } : {}),
        // Explicit `null` is the only way to CLEAR the scope; omitting the field
        // leaves the stored project alone. Never sent while pinned: the server owns
        // the destination there, and echoing it back would only be a chance to
        // disagree with a pin that changed since the editor opened.
        ...(dirtyFields.chatProjectId && pinnedProjectId == null
          ? { chatProjectId: values.chatProjectId || null }
          : {}),
        ...(changesRoots && { codeWorkspaces: values.codeWorkspaces }),
        ...(cadenceTouched ? { cadence } : {}),
        ...(startTouched ? { startsAt: bounds.startsAt } : {}),
        ...(endTouched ? { endsAt: bounds.endsAt } : {}),
        ...(countTouched ? { maxRuns: bounds.maxRuns } : {}),
        // A finished schedule is off, and giving it time to run again is asking it to.
        ...(timingTouched && schedule.finishedAt != null ? { enabled: true } : {}),
        ...(dirtyFields.timezone === true ? { timezone: values.timezone } : {}),
        ...(dirtyFields.mcpStrict === true ? { mcpStrict: values.mcpStrict } : {}),
      };
      // No field touched: a field-less PATCH is refused server-side (it would rotate
      // the schedule's fencing for a request that changes nothing). A choice that is not the
      // grant in force is stored through the schedule's authorization step instead, which
      // leaves the schedule's revision alone. Otherwise there is nothing to save.
      if (Object.keys(payload).length === 0) {
        if (!(authorizes && authorization.value && authorization.unsaved)) {
          onDone(latest.current);
          return;
        }
        const { expectedRevision, ...choice } = authorization.value;
        authorize.mutate(
          { ...choice, expectedRevision: expectedRevision ?? null },
          {
            onSuccess: () => updated(latest.current),
            onError: (error) => refused(error as Error),
          },
        );
        return;
      }
      updateSchedule.mutate({
        id: schedule.id,
        // Fence on the revision this editor OPENED with (not the live prop, which
        // polling refreshes under the stale form): cadence is rebuilt whole from the
        // opening snapshot, so an edit from another tab would otherwise be silently
        // overwritten, and the server answers 409 instead.
        payload: {
          ...payload,
          ...(authorizes && choice && { authorization: choice }),
          ...(openedConfigRevision.current != null
            ? { expectedConfigRevision: openedConfigRevision.current }
            : {}),
        },
      });
      return;
    }
    const content = {
      name: values.name.trim(),
      prompt: values.prompt.trim(),
      agent_id: values.agent_id,
      ...(pinnedProjectId == null && values.chatProjectId
        ? { chatProjectId: values.chatProjectId }
        : {}),
      ...(changesRoots && { codeWorkspaces: values.codeWorkspaces }),
      cadence,
      ...(bounds.startsAt != null && { startsAt: bounds.startsAt }),
      ...(bounds.endsAt != null && { endsAt: bounds.endsAt }),
      ...(bounds.maxRuns != null && { maxRuns: bounds.maxRuns }),
      timezone: values.timezone,
      ...(values.targetConversationId !== ''
        ? { target: 'fixed' as const, targetConversationId: values.targetConversationId }
        : { target: 'new' as const }),
      enabled: true,
      ...(values.mcpStrict && { mcpStrict: true }),
      ...(authorizes && choice && { authorization: choice }),
    };
    // STABLE across retries of the SAME intent, which is the whole point: the server
    // commits the row and arms it in two writes, so a failure between them leaves the
    // client unable to tell what persisted, and a fresh key per attempt would make each
    // retry a new schedule. But the server pins each key to the exact payload it first
    // saw, so once the user EDITS the form after a failed attempt, this is a new intent
    // and needs a new key, or the retry answers 409 until the editor is reopened.
    const fingerprint = JSON.stringify(content);
    if (lastAttemptedPayload.current != null && lastAttemptedPayload.current !== fingerprint) {
      createRequestId.current = v4();
    }
    lastAttemptedPayload.current = fingerprint;
    const payload: TCreateSchedule = {
      ...content,
      clientRequestId: createRequestId.current,
    };
    createSchedule.mutate(payload);
  };

  /** Flattened so the memo below depends on its VALUE: the array identity changes on
   *  every render, which would re-walk croner each time. */
  const daysKey = daysOfWeek.join(',');

  /** Read by the summary, the preview and the interval floor, each of which walks
   *  croner. Memoized so a name or prompt keystroke does not re-derive all three. */
  const previewCadence = useMemo(
    () => buildCadence({ frequency, hour, minute, daysOfWeek, expression, date, timezone }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `daysKey` IS `daysOfWeek`
    [frequency, hour, minute, daysKey, expression, date, timezone],
  );

  /** Weekly with nothing selected is expressible in the form but not on the wire (the
   *  payload schema requires at least one day), so it blocks submit rather than
   *  silently saving as Monday. */
  const daysAreValid = frequency !== 'weekly' || daysOfWeek.length > 0;

  /** Validated in the schedule's own timezone, the same argument the server passes, so
   *  a zone-sensitive expression cannot pass here and be refused there. */
  const cronIsValid = useMemo(
    () => frequency !== 'cron' || isValidCronExpression(expression.trim(), timezone),
    [frequency, expression, timezone],
  );

  const runsUsed = schedule?.runsUsed ?? 0;
  /** What is left to run between the first and the last day, where they are chosen. */
  const runsLeft = useMemo(() => {
    const { startsAt, endsAt, maxRuns: total } = bounds;
    if (!cronIsValid || !daysAreValid || previewCadence == null) return [];
    if (frequency !== 'cron' && endsAt == null) return [];
    const count = Math.min(PREVIEW_RUN_COUNT, Math.max(0, (total ?? Infinity) - runsUsed));
    const start = startsAt == null ? undefined : new Date(startsAt);
    const runs = nextRunInstants(previewCadence, timezone, count, start);
    return endsAt == null ? runs : runs.filter((run) => run <= new Date(endsAt));
  }, [frequency, cronIsValid, daysAreValid, previewCadence, timezone, bounds, runsUsed]);

  /** The floor binds exactly where the API binds it: to a cadence that will actually
   *  be submitted, and to any edit leaving the schedule enabled. Renaming a DISABLED
   *  schedule whose stored cadence predates a raised floor is a valid maintenance edit
   *  the API accepts, so the editor must not hold it hostage to a timing change. */
  const floorApplies = schedule == null || timingTouched || enabled;

  /** Checked against the SAME function the server enforces with, so the editor never
   *  offers a submit the API would answer 400 to. Only meaningful once the expression
   *  parses: an unfireable one reports a zero-minute gap, which would otherwise
   *  surface as "too frequent" instead of "never runs". The zone is load-bearing: without
   *  it this measures the nominal gap while the API measures the DST-compressed one. */
  const belowFloor = useMemo(
    () =>
      floorApplies &&
      cronIsValid &&
      daysAreValid &&
      minIntervalMinutes != null &&
      previewCadence != null &&
      cadenceIntervalMinutes(previewCadence, timezone) < minIntervalMinutes,
    [floorApplies, cronIsValid, daysAreValid, minIntervalMinutes, previewCadence, timezone],
  );

  /** Checked where a time was just chosen: a stored one that has passed may still be renamed. */
  const timeIsNew = schedule == null || timingTouched;
  const dateIsValid = previewCadence != null;
  const ahead =
    timeIsNew && previewCadence != null && isOnceCadence(previewCadence)
      ? new Date(previewCadence.at).getTime() - Date.now()
      : null;
  const hasPassed = ahead != null && ahead <= 0;
  const isTooFar = ahead != null && ahead > ONCE_MAX_DAYS * DAY_MS;
  /** The bound that leaves no run, or that is asked for and still empty. */
  const [problemWith, boundError] = useMemo((): [('start' | 'end' | 'runs')?, (string | null)?] => {
    const { startsAt, endsAt, maxRuns: total } = bounds;
    const wants = (value: ScheduleEnds) => !isOnce && (ends === value || ends === 'both');
    if (wants('date') && endsAt == null) return ['end', localize('com_ui_schedule_date_required')];
    if (wants('count') && (total == null || !Number.isInteger(total) || total < 1)) {
      return ['runs', localize('com_ui_schedule_runs_required')];
    }
    if (!timeIsNew || !cronIsValid || !daysAreValid) return [];
    if (total != null && total <= runsUsed) {
      return ['runs', localize('com_ui_schedule_runs_used_up', { count: runsUsed })];
    }
    if (startsAt != null && endsAt != null && startsAt >= endsAt) {
      return ['start', localize('com_ui_schedule_start_after_end')];
    }
    return endsAt != null && runsLeft.length === 0
      ? ['end', localize('com_ui_schedule_no_run_left')]
      : [];
  }, [bounds, ends, isOnce, timeIsNew, cronIsValid, daysAreValid, runsUsed, runsLeft, localize]);

  let cadenceError: string | null = null;
  if (!dateIsValid) {
    cadenceError = localize('com_ui_schedule_date_required');
  } else if (hasPassed) {
    cadenceError = localize('com_ui_schedule_time_passed');
  } else if (isTooFar) {
    cadenceError = localize('com_ui_schedule_too_far', { days: ONCE_MAX_DAYS });
  } else if (!daysAreValid) {
    cadenceError = localize('com_ui_schedule_days_required');
  } else if (belowFloor && minIntervalMinutes != null) {
    cadenceError = localize('com_ui_schedule_min_interval', { minutes: minIntervalMinutes });
  } else if (boundError != null) {
    cadenceError = boundError;
  }
  const [name, prompt] = watch(['name', 'prompt']);
  const filled = name.trim() !== '' && prompt.trim() !== '' && selectedAgentId !== '';
  const canSubmit =
    cronIsValid &&
    daysAreValid &&
    dateIsValid &&
    !hasPassed &&
    !isTooFar &&
    boundError == null &&
    !belowFloor &&
    !isLoading &&
    (schedule != null || targetConversationId === '' || canChooseTarget) &&
    // Something to allow, and nothing allowed yet: the schedule would only be refused its tools.
    !(
      authorizes &&
      (changesRoots
        ? !confirmsRoots || (proposedRoots != null && choice == null)
        : authorization.owed && choice == null)
    );

  /** The offset disambiguates two similar names, which matters now that the zone is
   *  something the user picks rather than the browser's own. */
  const timezoneOffset = useMemo(() => formatTimezoneOffset(timezone, locale), [timezone, locale]);
  const zoneLabel = timezoneOffset ? `${timezone} (${timezoneOffset})` : timezone;
  const summary =
    previewCadence == null
      ? zoneLabel
      : `${describeSchedule(
          {
            cadence: previewCadence,
            timezone,
            startsAt: bounds.startsAt ?? undefined,
            endsAt: bounds.endsAt ?? undefined,
            maxRuns: bounds.maxRuns ?? undefined,
          },
          localize,
          locale,
          prefersMeridiem,
          weekStartsOn,
        )} · ${zoneLabel}`;

  return {
    form,
    schedule,
    submit: handleSubmit(onSubmit, () => onFailed?.()),
    /** An update made outside the form (the Enabled switch) is a newer stored schedule: the
     *  fields not edited here take its values before the fence moves on, so the next save
     *  never sends a value from before that update under its newer revision. */
    adopt: (updated: TSchedule) => {
      latest.current = updated;
      setEnabled(updated.enabled === true);
      form.reset(getDefaultValues(updated), { keepDirtyValues: true });
      if (updated.configRevision != null) {
        openedConfigRevision.current = updated.configRevision;
      }
    },
    control,
    locale,
    isLoading,
    failed,
    dismissFailure,
    canSubmit,
    /** Whether every field the form always asks for holds something. */
    filled,
    mcpRecoveryOutcomes,
    workspaces: {
      visible: supportsWorkspaces || schedule?.codeWorkspaces != null,
      editable: supportsWorkspaces && authorizes,
      selections: selectedWorkspaces,
      proposed: proposedRoots,
      changed: changesRoots,
      scope: workspaceScope,
      confirmed: confirmsRoots,
      confirm: (checked: boolean) => setConfirmedScope(checked ? confirmation : null),
      change: (selections: ScheduleFormValues['codeWorkspaces']) => {
        setConfirmedScope(null);
        form.setValue('codeWorkspaces', selections, { shouldDirty: true });
      },
      changeAgent: () => {
        setConfirmedScope(null);
        form.setValue('codeWorkspaces', null, { shouldDirty: true });
      },
    },
    authorization: {
      enabled: authorizes,
      onChange: setAuthorization,
      unsaved: authorization.unsaved,
    },
    values: { frequency, hour, minute, daysOfWeek, expression, timezone, selectedAgentId, ends },
    changeEnds,
    prefersMeridiem,
    weekIndexes: weekdayIndexes,
    agents: { items: agentItems, names: agentNames },
    target: {
      fixed,
      selectable:
        canChooseTarget && selectedAgentId !== '' && (!requireProject || !!displayedProjectId),
      projectId: displayedProjectId,
      reset: changeTargetScope,
    },
    fillsFields,
    /** Whether it runs, as last stored, switch included. */
    enabled,
    projects: {
      items: projectItems,
      pinnedId: pinnedProjectId,
      required: requireProject,
      visible: showProjectField,
      displayName: projectDisplayName,
      onOpenChange: setProjectPickerOpen,
      /** A page failed, the first or a later one: the picker stops draining, so it needs a
       *  way to ask again, for the page that failed. */
      failure: projectsFailure,
      failed: isProjectsError,
      retry: retryProjects,
      retrying: isFetchingMoreProjects,
    },
    frequencyOptions,
    timezoneItems,
    cadence: {
      cronIsValid,
      belowFloor,
      daysAreValid,
      error: cadenceError,
      canStart,
      /** What may end it; only `never` where the server knows no end. */
      endOptions,
      /** The bound the message is about, where it is about one. */
      problemWith,
      summary,
      /** Only an expression needs them spelled out. */
      previewRuns: frequency === 'cron' ? runsLeft : [],
    },
  };
}

export type ScheduleForm = ReturnType<typeof useScheduleForm>;
