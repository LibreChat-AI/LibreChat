import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { PermissionTypes, Permissions, SCHEDULE_CRON_MAX_LENGTH } from 'librechat-data-provider';
import { History, Folder, LockKeyhole, Maximize2, Play, ShieldCheck, Trash2 } from 'lucide-react';
import {
  EmptyState,
  Alert,
  Button,
  Chip,
  ControlCombobox,
  Input,
  Label,
  MinutePicker,
  Radio,
  Spinner,
  Switch,
  Textarea,
  TimePicker,
  TooltipAnchor,
} from '@librechat/client';
import type { ScheduleFrequency, TSchedule } from 'librechat-data-provider';
import type { ComponentProps } from 'react';
import type { BoundField } from '~/components/SidePanel/Schedules/Bounds';
import type { SaveState } from '~/components/Workspace/Page/Status';
import {
  LeaveHistoryGuard,
  useAskBeforeLeaving,
  useAskOtherLeaveGuards,
  useRegisterLeaveGuard,
  useSaveShortcut,
  useUnloadGuard,
} from '~/components/Workspace/Page/guard';
import {
  describeLateness,
  formatRunInstant,
  formatScheduleDay,
  formatScheduleDayNarrow,
} from '~/components/SidePanel/Schedules/cadence';
import ScheduleMCPRecovery from '~/components/SidePanel/Schedules/ScheduleMCPRecovery';
import { CHAT_RUNS, runLabel } from '~/components/SidePanel/Agents/Events/labels';
import ScheduleMCPWait from '~/components/SidePanel/Schedules/ScheduleMCPWait';
import DeleteSchedule from '~/components/SidePanel/Schedules/DeleteSchedule';
import { useScheduleRunHistory, useSchedulesQuery } from '~/data-provider';
import useScheduleActions from '~/components/SidePanel/Schedules/actions';
import Placeholders from '~/components/SidePanel/Schedules/Placeholders';
import { CompactEmpty } from '~/components/SidePanel/Agents/Tools/List';
import Destination from '~/components/SidePanel/Schedules/Destination';
import { DEFAULT_CRON } from '~/components/SidePanel/Schedules/values';
import useScheduleView from '~/components/SidePanel/Schedules/view';
import useScheduleForm from '~/components/SidePanel/Schedules/form';
import { ToolFields } from '~/components/SidePanel/Schedules/Tools';
import DateField from '~/components/SidePanel/Schedules/DateField';
import { useWorkspace } from '~/components/Workspace/presentation';
import { FieldLabel } from '~/components/Workspace/Page/Field';
import Consent from '~/components/SidePanel/Schedules/Consent';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import Bounds from '~/components/SidePanel/Schedules/Bounds';
import useSidebarToggle from '~/hooks/Nav/useSidebarToggle';
import { activityHref } from '~/components/Workspace/paths';
import BackButton from '~/components/SidePanel/BackButton';
import Status from '~/components/Workspace/Page/Status';
import Leave from '~/components/Workspace/Page/Leave';
import { useHasAccess, useLocalize } from '~/hooks';
import { cn, getMessageTimestamp } from '~/utils';
import EditorFooter from './EditorFooter';
import { passedReason } from './results';

const PANEL_FORM_ID = 'automations-schedule-panel-form';

const PLACEHOLDER: TSchedule = {
  id: '',
  user: '',
  name: '',
  prompt: '',
  agent_id: '',
  cadence: { frequency: 'daily', hour: 9, minute: 0 },
  timezone: 'UTC',
  target: 'new',
  enabled: true,
  runCount: 0,
  failureCount: 0,
  createdAt: '',
  updatedAt: '',
};

function BoundLabel({ id, label, children }: ComponentProps<BoundField>) {
  const page = useWorkspace();
  return (
    <div data-agent-field={page ? '' : undefined} className="flex flex-col gap-1">
      <Label id={id} variant="secondary">
        {label}
      </Label>
      {children}
    </div>
  );
}

interface SchedulePanelEditorProps {
  /** Stored schedule when editing, or undefined when creating. */
  schedule?: TSchedule;
  /** Optional preset agent id when creating from an agent context. */
  agentId?: string;
  /** Whether MCP tool consent is enabled on the deployment. */
  consentEnabled: boolean;
  /** Returns to the Automations list. */
  onBack: () => void;
  /** Called once a schedule is deleted so the list restores focus cleanly. */
  onDeleted: (id: string) => void;
}

/**
 * Side-panel presentation of the unified schedule editor.
 * Reuses `useScheduleForm`, `useScheduleActions`, and `useScheduleView` so panel and full-page
 * editors enforce identical validation, revision fencing, idempotency, and MCP recovery.
 */
export default function SchedulePanelEditor({
  schedule,
  agentId,
  consentEnabled,
  onBack,
  onDeleted,
}: SchedulePanelEditorProps) {
  const [saved, setSaved] = useState<{ schedule?: TSchedule; round: number }>({
    schedule,
    round: 0,
  });
  const adoptedQuery = useSchedulesQuery({
    enabled: schedule == null && saved.schedule != null,
  });
  const live =
    schedule ??
    (saved.schedule != null
      ? adoptedQuery.data?.schedules.find((item) => item.id === saved.schedule?.id)
      : undefined);

  return (
    <SchedulePanelBody
      key={saved.round}
      base={saved.schedule}
      live={live}
      agentId={agentId}
      consentEnabled={consentEnabled}
      shouldAutoFocus={saved.round === 0}
      onBack={onBack}
      onDeleted={onDeleted}
      onAdopted={(next) => setSaved((prev) => ({ ...prev, schedule: next }))}
      onDiscarded={() =>
        setSaved((prev) => ({ schedule: live ?? prev.schedule, round: prev.round + 1 }))
      }
      onSaved={(next) => setSaved((prev) => ({ schedule: next, round: prev.round + 1 }))}
    />
  );
}

function SchedulePanelBody({
  base,
  live,
  agentId,
  consentEnabled,
  shouldAutoFocus,
  onBack,
  onDeleted,
  onAdopted,
  onDiscarded,
  onSaved,
}: {
  base?: TSchedule;
  live?: TSchedule;
  agentId?: string;
  consentEnabled: boolean;
  shouldAutoFocus: boolean;
  onBack: () => void;
  onDeleted: (id: string) => void;
  onAdopted: (schedule: TSchedule) => void;
  onDiscarded: () => void;
  onSaved: (schedule: TSchedule) => void;
}) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const isSmallScreen = useDrawerViewport();
  const { setSidebarOpen } = useSidebarToggle();
  const { i18n } = useTranslation();
  const navigateMain = useCallback(
    (to: string) => {
      if (isSmallScreen) {
        setSidebarOpen(false, () => navigate(to));
        return;
      }
      navigate(to);
    },
    [isSmallScreen, setSidebarOpen, navigate],
  );
  const page = useWorkspace();
  const EmptyRuns = page ? CompactEmpty : EmptyState;
  const titleId = useId();
  const triggerHeadingId = useId();
  const runsHeadingId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const deleteButtonRef = useRef<HTMLButtonElement>(null);
  const consentButtonRef = useRef<HTMLButtonElement>(null);
  const projectRequiredRef = useRef(false);
  const afterSave = useRef<((saved?: TSchedule) => void) | null>(null);
  const cancelPendingLeave = useRef<(() => void) | null>(null);
  const [pendingLeave, setPendingLeave] = useState<{
    go: (saved?: TSchedule) => void;
    cancel?: () => void;
    reason?: 'restore';
  } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [consenting, setConsenting] = useState(false);

  const canWrite = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.CREATE,
  });
  const isNew = base == null;
  const readOnly = !isNew && !canWrite;

  const f = useScheduleForm({
    schedule: base,
    agentId,
    onDone: (done) => {
      cancelPendingLeave.current = null;
      if (done != null) {
        onSaved(done);
      }
      if (isNew) {
        const next = afterSave.current ?? onBack;
        afterSave.current = null;
        next(done);
        return;
      }
      afterSave.current?.(done);
      afterSave.current = null;
    },
    onFailed: () => {
      afterSave.current = null;
      cancelPendingLeave.current?.();
      cancelPendingLeave.current = null;
    },
  });

  const {
    control,
    form: {
      register,
      watch,
      setValue,
      formState: { isDirty, isSubmitted, errors },
    },
    locale,
    prefersMeridiem,
    frequencyOptions,
    timezoneItems,
    weekIndexes,
    values: { frequency, hour, minute, timezone, selectedAgentId },
    cadence,
    agents,
    projects,
    fillsFields,
    authorization,
    enabled: formEnabled,
  } = f;

  const current = live ?? base;
  /** The due run, while it waits for a server: it is told about instead of the last run. */
  const waits = current?.mcpWait;
  const view = useScheduleView(current ?? PLACEHOLDER);
  const actions = useScheduleActions(current ?? PLACEHOLDER, (updated) => {
    f.adopt(updated);
    onAdopted(updated);
  });
  const history = useScheduleRunHistory(!isNew && current != null);

  const recentRuns = useMemo(() => {
    if (isNew || current == null) {
      return [];
    }
    const fromHistory = (history.data?.pages ?? [])
      .flatMap((page) => page.runs)
      .filter((run) => run.scheduleId === current.id)
      .slice(0, 3);
    if (fromHistory.length > 0 || current.lastRun == null) {
      return fromHistory;
    }
    return [
      {
        id: `last:${current.id}:${current.lastRun.firedAt}`,
        scheduleId: current.id,
        scheduledFor: current.lastRun.scheduledFor ?? current.lastRun.firedAt,
        firedAt: current.lastRun.firedAt,
        status: current.lastRun.status,
        conversationId: current.lastRun.conversationId,
        reason: current.lastRun.reason,
      },
    ];
  }, [isNew, current, history.data?.pages]);

  const agentNames = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(view.agentsMap ?? {}).map(([id, agent]) => [id, agent?.name || id]),
      ),
    [view.agentsMap],
  );

  const timeLabels = useMemo(
    () => ({
      hour: localize('com_ui_schedule_hour'),
      minute: localize('com_ui_schedule_minute'),
      meridiem: localize('com_ui_schedule_meridiem'),
      am: localize('com_ui_schedule_am'),
      pm: localize('com_ui_schedule_pm'),
    }),
    [localize],
  );

  const weekdayOptions = useMemo(
    () =>
      weekIndexes.map((day) => ({
        day,
        label: formatScheduleDay(day, locale),
        narrow: formatScheduleDayNarrow(day, locale),
      })),
    [locale, weekIndexes],
  );

  useEffect(() => {
    if (shouldAutoFocus && !readOnly) {
      nameRef.current?.focus();
    }
  }, [shouldAutoFocus, readOnly]);

  const busy = f.isLoading || actions.toggling;
  const watchedName = watch('name');
  const invalid = isSubmitted && Object.keys(errors).length > 0;
  const pending = isDirty || (authorization.enabled && authorization.unsaved);
  const saveDisabled = !f.filled || !f.canSubmit || actions.toggling || (!isNew && !pending);
  const heading = localize(isNew ? 'com_ui_schedule_new' : 'com_ui_schedule_edit');
  const headerTitle = base?.name || watchedName || localize('com_ui_automations_new');
  const canInspectConsent = !isNew && (consentEnabled || base?.hasMCPConsent === true);

  const unsaved = pending && !readOnly;
  useSaveShortcut(formRef, page || !readOnly, readOnly || busy, page, sectionRef);
  useUnloadGuard(unsaved);

  const registerGuard = useCallback((go: () => void, onCancel?: () => void, reason?: 'restore') => {
    setPendingLeave({ go: () => go(), cancel: onCancel, reason });
  }, []);
  const guardId = useRegisterLeaveGuard(unsaved, registerGuard, { panel: true });
  const askBeforeLeaving = useAskBeforeLeaving();
  const askOtherLeaveGuards = useAskOtherLeaveGuards(guardId);

  let saveState: SaveState = 'saved';
  if (readOnly) {
    saveState = 'view';
  } else if (f.isLoading) {
    saveState = 'saving';
  } else if (f.failed) {
    saveState = 'failed';
  } else if (invalid) {
    saveState = 'invalid';
  } else if (pending) {
    saveState = 'unsaved';
  } else if (isNew) {
    saveState = 'new';
  }

  const guardMove = (go: (savedSchedule?: TSchedule) => void) => {
    if (pending && !readOnly) {
      setPendingLeave({ go });
      return;
    }
    go();
  };

  const expandToFullPage = (savedSchedule?: TSchedule) => {
    const targetId = savedSchedule?.id ?? (current != null && !isNew ? current.id : 'new');
    askOtherLeaveGuards(() => {
      onBack();
      const search = new URLSearchParams({ schedule: targetId });
      if (page && targetId === 'new' && agentId) {
        search.set('agent', agentId);
      }
      navigateMain(activityHref(search.toString()));
    });
  };
  const cronProblem = cadence.cronIsValid ? null : localize('com_ui_schedule_cron_invalid');
  const problem = cronProblem ?? cadence.error;
  const isCron = frequency === 'cron';
  projectRequiredRef.current = projects.required && (base == null || formEnabled);
  const nameField = register('name', { required: localize('com_ui_field_required') });

  const selectedAgent = agents.items.find((item) => item.value === selectedAgentId);

  return (
    <section
      ref={sectionRef}
      aria-labelledby={titleId}
      data-testid="automations-schedule-panel-editor"
      className="flex h-full w-full flex-col overflow-hidden pt-2"
    >
      <div className="flex items-center gap-2 px-3 pb-3">
        <BackButton
          ref={backButtonRef}
          labelKey="com_ui_schedule_back"
          onClick={() => guardMove(onBack)}
        />
        <h2
          id={titleId}
          className="text-text-primary min-w-0 flex-1 truncate text-sm font-semibold"
        >
          {page && isNew ? heading : headerTitle}
        </h2>
        <TooltipAnchor
          description={localize('com_ui_automations_open_full_page')}
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-button-sm"
              aria-label={localize('com_ui_automations_open_full_page')}
              onClick={() => guardMove(expandToFullPage)}
            >
              <Maximize2 className="size-4" aria-hidden="true" />
            </Button>
          }
        />
      </div>

      <Status state={saveState} className="sr-only" />

      <form
        ref={formRef}
        id={PANEL_FORM_ID}
        noValidate={true}
        aria-label={heading}
        onSubmit={(event) => {
          if (f.isLoading) {
            event.preventDefault();
            return;
          }
          if (actions.toggling) {
            event.preventDefault();
            afterSave.current = null;
            cancelPendingLeave.current?.();
            cancelPendingLeave.current = null;
            return;
          }
          void f.submit(event);
        }}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-3 pb-4">
          {f.failed && (
            <Alert variant="error">
              <div className="flex items-center justify-between gap-2">
                <span>{localize('com_ui_error')}</span>
                <Button type="button" variant="ghost" size="xs" onClick={f.dismissFailure}>
                  {localize('com_ui_close')}
                </Button>
              </div>
            </Alert>
          )}
          {actions.toggleError != null && (
            <Alert variant="error">
              <div className="flex items-center justify-between gap-2">
                <span>{actions.toggleError}</span>
                <Button type="button" variant="ghost" size="xs" onClick={actions.clearToggleError}>
                  {localize('com_ui_close')}
                </Button>
              </div>
            </Alert>
          )}
          {waits != null && (
            <Alert variant="info">
              <ScheduleMCPWait
                wait={waits}
                strict={current?.mcpStrict === true}
                busy={actions.deciding}
                onDecide={readOnly ? undefined : actions.decide}
              />
            </Alert>
          )}
          {(f.mcpRecoveryOutcomes.length > 0 || (waits == null && actions.outcomes.length > 0)) && (
            <Alert variant="warning">
              <ScheduleMCPRecovery
                passed={current?.lastRun?.status === 'skipped_mcp'}
                outcomes={
                  f.mcpRecoveryOutcomes.length > 0 ? f.mcpRecoveryOutcomes : actions.outcomes
                }
                at={current?.lastRun?.firedAt}
                onRunAgain={
                  readOnly || pending || busy || actions.running
                    ? undefined
                    : () => actions.runNow()
                }
                fallbackAgentId={base?.agent_id ?? selectedAgentId}
                agentNames={f.mcpRecoveryOutcomes.length > 0 ? agents.names : agentNames}
                onOpenAgent={(ownerId) =>
                  askBeforeLeaving(() =>
                    navigateMain(`/c/new?agent_id=${encodeURIComponent(ownerId)}`),
                  )
                }
              />
            </Alert>
          )}
          {!isNew && actions.disabledLabel != null && (
            <div>
              <Chip tone="error" wrap={true}>
                {localize(actions.disabledLabel)}
              </Chip>
            </div>
          )}

          <fieldset disabled={readOnly || f.isLoading} className="contents">
            <div data-agent-field={page ? '' : undefined} className="flex min-w-0 flex-col gap-1.5">
              <FieldLabel
                htmlFor="schedule-panel-name"
                label={localize('com_ui_name')}
                required={true}
                error={errors.name?.message}
                errorId="schedule-panel-name-message"
              />
              <Input
                id="schedule-panel-name"
                autoComplete="off"
                placeholder={localize('com_ui_schedule_name_placeholder')}
                aria-required={true}
                aria-invalid={errors.name != null}
                aria-describedby={errors.name ? 'schedule-panel-name-message' : undefined}
                {...nameField}
                ref={(el) => {
                  nameField.ref(el);
                  nameRef.current = el;
                }}
              />
            </div>

            <section aria-labelledby={triggerHeadingId} className="flex flex-col gap-2.5">
              <div data-agent-field={page ? 'trigger' : undefined} className="contents">
                <Label id={triggerHeadingId} variant={page ? 'secondary' : 'section'}>
                  {localize('com_ui_automations_trigger')}
                </Label>
                <Controller
                  name="frequency"
                  control={control}
                  render={({ field }) => (
                    <Radio
                      options={frequencyOptions}
                      value={field.value}
                      onChange={(value) => field.onChange(value as ScheduleFrequency)}
                      fullWidth
                      wrap
                      aria-labelledby={triggerHeadingId}
                    />
                  )}
                />
              </div>
              {isCron && (
                <div data-agent-field={page ? '' : undefined} className="flex flex-col gap-1">
                  <Label htmlFor="schedule-panel-cron" variant="secondary">
                    {localize('com_ui_schedule_cron_expression')}
                  </Label>
                  <Input
                    id="schedule-panel-cron"
                    spellCheck={false}
                    autoComplete="off"
                    placeholder={DEFAULT_CRON}
                    maxLength={SCHEDULE_CRON_MAX_LENGTH}
                    aria-invalid={!cadence.cronIsValid || cadence.belowFloor}
                    aria-describedby={problem ? 'schedule-panel-cadence-message' : undefined}
                    data-testid="schedule-cron-input"
                    {...register('expression')}
                  />
                </div>
              )}
              {frequency === 'weekly' && (
                <div data-agent-field={page ? '' : undefined} className="flex flex-col gap-1">
                  <Label id="schedule-panel-days-label" variant="secondary">
                    {localize('com_ui_schedule_days')}
                  </Label>
                  <Controller
                    name="daysOfWeek"
                    control={control}
                    render={({ field }) => (
                      <div
                        role="group"
                        aria-labelledby="schedule-panel-days-label"
                        className="flex gap-1"
                      >
                        {weekdayOptions.map(({ day, label, narrow }) => {
                          const selected = field.value.includes(day);
                          return (
                            <TooltipAnchor
                              key={day}
                              description={label}
                              render={
                                <Button
                                  type="button"
                                  variant="outline-toggle"
                                  size="sm"
                                  aria-pressed={selected}
                                  aria-label={label}
                                  data-testid={`schedule-day-${day}`}
                                  className="min-w-0 flex-1"
                                  onClick={() =>
                                    field.onChange(
                                      selected
                                        ? field.value.filter((value: number) => value !== day)
                                        : [...field.value, day].sort((a, b) => a - b),
                                    )
                                  }
                                >
                                  {narrow}
                                </Button>
                              }
                            />
                          );
                        })}
                      </div>
                    )}
                  />
                </div>
              )}
              {frequency === 'once' && (
                <div data-agent-field={page ? '' : undefined} className="flex flex-col gap-1">
                  <Label id="schedule-panel-date-label" variant="secondary">
                    {localize('com_ui_date')}
                  </Label>
                  <DateField
                    f={f}
                    id="schedule-panel-date"
                    labelledBy="schedule-panel-date-label"
                    describedBy={problem ? 'schedule-panel-cadence-message' : undefined}
                  />
                </div>
              )}
              {!isCron && (
                <div data-agent-field={page ? '' : undefined} className="flex flex-col gap-1">
                  <Label id="schedule-panel-time-label" variant="secondary">
                    {localize(
                      frequency === 'hourly'
                        ? 'com_ui_schedule_minutes_past_hour'
                        : 'com_ui_schedule_time',
                    )}
                  </Label>
                  {frequency === 'hourly' ? (
                    <Controller
                      name="minute"
                      control={control}
                      render={({ field }) => (
                        <MinutePicker
                          portal={true}
                          minute={field.value}
                          onChange={field.onChange}
                          label={localize('com_ui_schedule_minute')}
                          labelledBy="schedule-panel-time-label"
                          className="max-w-[8rem]"
                        />
                      )}
                    />
                  ) : (
                    <TimePicker
                      portal={true}
                      hour={hour}
                      minute={minute}
                      onChange={(next) => {
                        setValue('hour', next.hour, { shouldDirty: true });
                        setValue('minute', next.minute, { shouldDirty: true });
                      }}
                      labels={timeLabels}
                      labelledBy="schedule-panel-time-label"
                      locale={locale}
                      hour12={prefersMeridiem}
                    />
                  )}
                </div>
              )}
              <div data-agent-field={page ? '' : undefined} className="flex flex-col gap-1">
                <Label htmlFor="schedule-panel-timezone" variant="secondary">
                  {localize('com_ui_schedule_timezone')}
                </Label>
                <Controller
                  name="timezone"
                  control={control}
                  render={({ field }) => (
                    <ControlCombobox
                      selectedValue={field.value}
                      displayValue={field.value}
                      selectPlaceholder={localize('com_ui_schedule_timezone')}
                      searchPlaceholder={localize('com_ui_schedule_timezone_search')}
                      setValue={field.onChange}
                      items={timezoneItems}
                      ariaLabel={localize('com_ui_schedule_timezone')}
                      selectId="schedule-panel-timezone"
                      isCollapsed={false}
                      showCarat={true}
                      placement="bottom-start"
                      portal={true}
                      matchTriggerWidth={true}
                      variant="field"
                    />
                  )}
                />
              </div>
              <Bounds
                f={f}
                prefix="schedule-panel"
                messageId="schedule-panel-cadence-message"
                Field={BoundLabel}
              />
              {problem != null ? (
                <p
                  id="schedule-panel-cadence-message"
                  role="alert"
                  className="text-status-error text-xs"
                >
                  {problem}
                </p>
              ) : (
                <p
                  data-testid="schedule-summary"
                  className="text-text-secondary text-xs break-words"
                >
                  {cadence.summary}
                </p>
              )}
              {cadence.previewRuns.length > 0 && (
                <div data-testid="schedule-preview" className="flex flex-col gap-0.5">
                  <p className="text-text-primary text-xs font-medium">
                    {localize('com_ui_schedule_next_runs')}
                  </p>
                  <ul className="text-text-secondary flex flex-col gap-0.5 text-xs">
                    {cadence.previewRuns.map((run) => (
                      <li key={run.getTime()}>
                        {formatRunInstant(run, timezone, locale, prefersMeridiem)}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>

            <div data-agent-field={page ? '' : undefined} className="flex min-w-0 flex-col gap-1.5">
              <FieldLabel
                htmlFor="schedule-panel-agent"
                label={localize('com_ui_agent')}
                required={true}
                error={errors.agent_id?.message}
                errorId="schedule-panel-agent-message"
              />
              <Controller
                name="agent_id"
                control={control}
                rules={{ required: localize('com_ui_field_required') }}
                render={({ field }) => (
                  <ControlCombobox
                    selectedValue={field.value}
                    displayValue={selectedAgent?.label ?? ''}
                    SelectIcon={selectedAgent?.icon}
                    selectPlaceholder={localize('com_ui_select_agent')}
                    searchPlaceholder={localize('com_agents_search_name')}
                    setValue={(nextAgentId) => {
                      if (nextAgentId !== field.value) {
                        f.workspaces.changeAgent();
                        f.target.reset();
                      }
                      field.onChange(nextAgentId);
                    }}
                    onBlur={field.onBlur}
                    disabled={f.target.fixed}
                    items={agents.items}
                    ariaLabel={localize('com_ui_agent')}
                    ariaInvalid={errors.agent_id != null}
                    ariaDescribedBy={errors.agent_id ? 'schedule-panel-agent-message' : undefined}
                    selectId="schedule-panel-agent"
                    isCollapsed={false}
                    showCarat={true}
                    placement="bottom-start"
                    portal={true}
                    matchTriggerWidth={true}
                    variant="field"
                  />
                )}
              />
            </div>

            <Controller
              name="prompt"
              control={control}
              rules={{ required: localize('com_ui_field_required') }}
              render={({ field }) => {
                const insert = fillsFields && (
                  <Placeholders
                    placement="bottom-end"
                    onInsert={(placeholder) => {
                      const element = promptRef.current;
                      const value = field.value ?? '';
                      const start = element?.selectionStart ?? value.length;
                      const end = element?.selectionEnd ?? value.length;
                      field.onChange(value.slice(0, start) + placeholder + value.slice(end));
                      requestAnimationFrame(() => {
                        element?.focus();
                        const at = start + placeholder.length;
                        element?.setSelectionRange(at, at);
                      });
                    }}
                  />
                );
                return (
                  <div
                    data-agent-field={page ? 'prompt' : undefined}
                    className="flex min-w-0 flex-col gap-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <FieldLabel
                          htmlFor="schedule-panel-prompt"
                          label={localize('com_ui_prompt')}
                          required={true}
                          error={errors.prompt?.message}
                          errorId="schedule-panel-prompt-message"
                        />
                      </div>
                      {!page && insert}
                    </div>
                    <Textarea
                      id="schedule-panel-prompt"
                      rows={page ? 3 : 4}
                      value={field.value}
                      onChange={field.onChange}
                      onBlur={field.onBlur}
                      ref={(el) => {
                        field.ref(el);
                        promptRef.current = el;
                      }}
                      placeholder={localize('com_ui_schedule_prompt_placeholder')}
                      aria-required={true}
                      aria-invalid={errors.prompt != null}
                      aria-describedby={errors.prompt ? 'schedule-panel-prompt-message' : undefined}
                    />
                    {page && insert}
                  </div>
                );
              }}
            />

            {projects.visible && (
              <div
                data-agent-field={page ? '' : undefined}
                className="flex min-w-0 flex-col gap-1.5"
              >
                <FieldLabel
                  htmlFor="schedule-panel-project"
                  label={localize('com_ui_schedule_project')}
                  required={projects.required}
                  error={errors.chatProjectId?.message}
                  errorId="schedule-panel-project-message"
                />
                {projects.pinnedId != null ? (
                  <div
                    id="schedule-panel-project"
                    data-testid="schedule-project-pinned"
                    className="border-border-light bg-surface-secondary text-text-secondary flex h-10 w-full items-center gap-2 rounded-xl border px-3 text-sm"
                  >
                    <Folder className="size-4 shrink-0" aria-hidden="true" />
                    <span className="truncate">{projects.displayName(projects.pinnedId)}</span>
                  </div>
                ) : (
                  <Controller
                    name="chatProjectId"
                    control={control}
                    rules={{
                      validate: (value) =>
                        !projectRequiredRef.current || !!value || localize('com_ui_field_required'),
                    }}
                    render={({ field }) => (
                      <ControlCombobox
                        selectedValue={field.value}
                        displayValue={field.value ? projects.displayName(field.value) : ''}
                        selectPlaceholder={localize(
                          projects.required
                            ? 'com_ui_select_project'
                            : 'com_ui_schedule_project_none',
                        )}
                        searchPlaceholder={localize('com_ui_search_projects')}
                        setValue={(projectId) => {
                          if (projectId !== field.value) f.target.reset();
                          field.onChange(projectId);
                        }}
                        onBlur={field.onBlur}
                        disabled={f.target.fixed}
                        items={projects.items}
                        SelectIcon={
                          <Folder className="text-text-secondary h-4 w-4" aria-hidden="true" />
                        }
                        ariaLabel={localize('com_ui_schedule_project')}
                        ariaInvalid={errors.chatProjectId != null}
                        ariaDescribedBy={
                          errors.chatProjectId ? 'schedule-panel-project-message' : undefined
                        }
                        selectId="schedule-panel-project"
                        isCollapsed={false}
                        showCarat={true}
                        placement="bottom-start"
                        portal={true}
                        matchTriggerWidth={true}
                        variant="field"
                        onOpenChange={projects.onOpenChange}
                      />
                    )}
                  />
                )}
                {projects.pinnedId == null && projects.failed && (
                  <p role="alert" className="text-text-secondary flex items-center gap-2 text-xs">
                    {localize('com_ui_projects_load_error')}
                    <Button
                      type="button"
                      variant="link"
                      size="sm"
                      onClick={projects.retry}
                      disabled={projects.retrying}
                    >
                      {localize('com_ui_retry')}
                    </Button>
                  </p>
                )}
              </div>
            )}

            {(canWrite || !isNew) && <Destination f={f} />}

            <div className="flex flex-col gap-3">
              <ToolFields f={f} formId={PANEL_FORM_ID} agentField={page} />
            </div>
          </fieldset>

          {!isNew && current != null && (
            <>
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 flex-col">
                  <Label id="schedule-panel-enabled-label" htmlFor="schedule-panel-enabled">
                    {localize('com_ui_schedule_enabled')}
                  </Label>
                  {current.enabled && view.nextRun != null && (
                    <span className="text-text-secondary text-xs">
                      {current.waiting
                        ? view.nextRun.full
                        : localize('com_ui_automations_next_run_in', { 0: view.nextRun.relative })}
                    </span>
                  )}
                </div>
                {current.finishedAt != null ? (
                  <span className="text-text-secondary text-sm">
                    {localize('com_ui_schedule_finished')}
                  </span>
                ) : (
                  <Switch
                    id="schedule-panel-enabled"
                    aria-labelledby="schedule-panel-enabled-label"
                    checked={current.enabled}
                    disabled={!canWrite || busy}
                    aria-busy={actions.toggling}
                    onCheckedChange={(checked) => {
                      if (busy) {
                        return;
                      }
                      actions.toggle(checked);
                    }}
                  />
                )}
              </div>
              {current.origin != null && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-text-secondary text-xs">
                    {localize('com_ui_schedule_origin')}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() =>
                      askBeforeLeaving(() =>
                        navigateMain(
                          `/c/${encodeURIComponent(current.origin?.conversationId ?? '')}`,
                        ),
                      )
                    }
                  >
                    {localize('com_ui_open')}
                  </Button>
                </div>
              )}

              {canInspectConsent && (
                <div>
                  <Button
                    ref={consentButtonRef}
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => setConsenting(true)}
                  >
                    <ShieldCheck className="size-4" aria-hidden="true" />
                    {localize('com_ui_schedule_consent_title')}
                  </Button>
                </div>
              )}

              <section aria-labelledby={runsHeadingId} className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label id={runsHeadingId} variant="section">
                    {localize('com_ui_automations_recent_runs')}
                  </Label>
                  <Button
                    type="button"
                    variant="section-add"
                    size="xs"
                    onClick={() =>
                      askBeforeLeaving(() =>
                        navigateMain(
                          activityHref(`automation=schedule:${encodeURIComponent(current.id)}`),
                        ),
                      )
                    }
                  >
                    {localize('com_ui_automations_view_all')}
                  </Button>
                </div>
                {history.isError && (
                  <Alert variant="error">
                    <div className="flex items-center justify-between gap-2">
                      <span>{localize('com_ui_error')}</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => {
                          void history.refetch();
                        }}
                      >
                        {localize('com_ui_retry')}
                      </Button>
                    </div>
                  </Alert>
                )}
                {!history.isError && !history.isLoading && recentRuns.length === 0 && (
                  <EmptyRuns icon={History} title={localize('com_ui_automations_no_runs_yet')} />
                )}
                {recentRuns.length > 0 && (
                  <ul className="flex flex-col gap-1.5">
                    {recentRuns.map((run) => {
                      const ts = getMessageTimestamp(
                        run.firedAt ?? run.scheduledFor,
                        i18n.language,
                        prefersMeridiem,
                      );
                      const why = passedReason(run);
                      const note =
                        why != null
                          ? localize(why)
                          : describeLateness(run, localize, i18n.language);
                      const isOk = run.status === 'success';
                      const isErr =
                        !run.stopped &&
                        (run.status === 'error' ||
                          run.status === 'interrupted' ||
                          run.status === 'refused');
                      return (
                        <li key={run.id} className="flex flex-col gap-0.5 py-0.5 text-xs">
                          <div className="flex items-center gap-2">
                            <span
                              aria-hidden="true"
                              className={cn(
                                'size-2 shrink-0 rounded-full',
                                isOk && 'bg-status-success',
                                isErr && 'bg-status-error',
                                run.stopped && 'bg-text-tertiary',
                                !isOk && !isErr && !run.stopped && 'bg-status-warning',
                              )}
                            />
                            <span className="text-text-primary truncate font-medium">
                              {localize(runLabel(run))}
                            </span>
                            {run.conversationId != null &&
                              CHAT_RUNS.has(run.status) &&
                              !run.waiting && (
                                <Button
                                  type="button"
                                  variant="link"
                                  size="xs"
                                  onClick={() =>
                                    askBeforeLeaving(() =>
                                      navigateMain(`/c/${encodeURIComponent(run.conversationId!)}`),
                                    )
                                  }
                                >
                                  {localize('com_ui_open')}
                                </Button>
                              )}
                            {ts != null && (
                              <TooltipAnchor
                                description={ts.absolute}
                                render={
                                  <time
                                    dateTime={ts.iso}
                                    className="text-text-secondary ms-auto shrink-0 tabular-nums"
                                  >
                                    {ts.relative}
                                  </time>
                                }
                              />
                            )}
                          </div>
                          {note != null && <p className="text-text-secondary ps-4">{note}</p>}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            </>
          )}
        </div>

        <EditorFooter>
          {readOnly ? (
            <span className="text-text-secondary flex items-center gap-2 text-xs">
              <LockKeyhole className="size-3.5" aria-hidden="true" />
              {localize('com_agents_editor_view_only')}
            </span>
          ) : (
            <div className="flex w-full items-center gap-2">
              {!isNew && current != null && (
                <>
                  <TooltipAnchor
                    description={localize('com_ui_delete')}
                    render={
                      <Button
                        ref={deleteButtonRef}
                        type="button"
                        variant="ghost"
                        size="icon-button-sm"
                        disabled={busy}
                        aria-label={localize('com_ui_delete')}
                        onClick={() => setDeleting(true)}
                      >
                        <Trash2 className="text-text-destructive size-4" aria-hidden="true" />
                      </Button>
                    }
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={actions.running || busy || waits != null}
                    onClick={() => actions.runNow()}
                  >
                    {actions.running ? (
                      <Spinner className="size-4" aria-hidden="true" />
                    ) : (
                      <Play className="size-4" aria-hidden="true" />
                    )}
                    {localize('com_ui_schedule_run_now')}
                  </Button>
                </>
              )}
              <Button
                type="submit"
                form={PANEL_FORM_ID}
                variant="submit"
                size="sm"
                className="ms-auto"
                disabled={saveDisabled}
                aria-busy={f.isLoading}
              >
                {f.isLoading && <Spinner className="size-4" aria-hidden="true" />}
                {localize(isNew ? 'com_ui_create' : 'com_ui_save')}
              </Button>
            </div>
          )}
        </EditorFooter>
      </form>

      {!isNew && current != null && (
        <>
          <DeleteSchedule
            open={deleting}
            onOpenChange={setDeleting}
            triggerRef={deleteButtonRef}
            scheduleId={current.id}
            scheduleName={current.name}
            onDeleted={() => onDeleted(current.id)}
          />
          {consenting && (
            <Consent
              canConfirm={canWrite}
              id={current.id}
              name={current.name}
              onOpenChange={setConsenting}
              triggerRef={consentButtonRef}
            />
          )}
        </>
      )}

      <LeaveHistoryGuard guardId={guardId} />

      <Leave
        isSaving={f.isLoading}
        open={pendingLeave != null}
        restoring={pendingLeave?.reason === 'restore'}
        onOpenChange={(open) => {
          if (!open) {
            pendingLeave?.cancel?.();
            setPendingLeave(null);
          }
        }}
        triggerRef={backButtonRef}
        description={localize('com_ui_schedule_leave_desc')}
        onDiscard={() => {
          const next = pendingLeave;
          setPendingLeave(null);
          // An agent-page move unmounts this editor only once all other drafts agree.
          // Keep the draft intact if a later leave question is cancelled.
          if (!page) onDiscarded();
          next?.go();
        }}
        onSave={() => {
          const next = pendingLeave;
          setPendingLeave(null);
          afterSave.current = next?.go ?? null;
          cancelPendingLeave.current = next?.cancel ?? null;
          formRef.current?.requestSubmit();
        }}
      />
    </section>
  );
}
