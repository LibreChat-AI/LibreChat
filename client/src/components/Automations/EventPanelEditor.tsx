import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import {
  ChevronDown,
  FlaskConical,
  LockKeyhole,
  Maximize2,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import {
  Alert,
  Button,
  ControlCombobox,
  Label,
  Spinner,
  Switch,
  Textarea,
  TooltipAnchor,
} from '@librechat/client';
import type {
  ConnectionChoice,
  ConnectionProvider,
  Subscription,
  SubscriptionActors,
} from 'librechat-data-provider';
import type { SaveState } from '~/components/Workspace/Page/Status';
import {
  LeaveHistoryGuard,
  useAskOtherLeaveGuards,
  useRegisterLeaveGuard,
  useSaveShortcut,
  useUnloadGuard,
} from '~/components/Workspace/Page/guard';
import {
  EventConditionsFields,
  EventConnectionField,
  EventDeliveryFields,
  EventRecentRuns,
  EventTypeField,
} from './EventFields';
import { grantWarning, runsAsApproved } from '~/components/SidePanel/Agents/Events/labels';
import Placeholders from '~/components/SidePanel/Agents/Events/Placeholders';
import EventGrant from '~/components/SidePanel/Agents/Events/EventGrant';
import { useAuthContext, useHasAccess, useLocalize } from '~/hooks';
import Project from '~/components/SidePanel/Agents/Events/Project';
import TestDialog from '~/components/SidePanel/Agents/Events/Test';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useAllEventSubscriptions } from '~/data-provider/Events';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { Required } from '~/components/Workspace/Page/Field';
import useSidebarToggle from '~/hooks/Nav/useSidebarToggle';
import { activityHref } from '~/components/Workspace/paths';
import EventAccess, { NewEventAccess } from './EventAccess';
import BackButton from '~/components/SidePanel/BackButton';
import Status from '~/components/Workspace/Page/Status';
import useAgentsMap from '~/hooks/Agents/useAgentsMap';
import Leave from '~/components/Workspace/Page/Leave';
import { subscriptionTitle } from './items';
import EventFollowed from './EventFollowed';
import { useEventForm } from './eventForm';
import EditorFooter from './EditorFooter';
import DeleteDialog from './DeleteDialog';
import RunNow from './RunNow';
import { cn } from '~/utils';

const PANEL_FORM_ID = 'automations-event-panel-form';

interface EventPanelEditorProps {
  /** Stored subscription when editing, or undefined when creating. */
  subscription?: Subscription;
  /** Optional provider preset when creating from the Create menu. */
  initialProvider?: ConnectionProvider;
  /** Optional preset agent id when creating from an agent context. */
  agentId?: string;
  /** Available connections the viewer may subscribe through. */
  connections: readonly ConnectionChoice[];
  /** Actor rules this deployment can decide. */
  decided?: readonly SubscriptionActors[];
  /** Whether the server fills in `{{field}}` placeholders. */
  placeholders: boolean;
  /** Server-reported maximum conditions per subscription. */
  ruleLimit?: number;
  manualRuns?: boolean;
  /** True when the subscription vanished from the list while this editor remained open. */
  removed?: boolean;
  /** Returns to the Automations list. */
  onBack: () => void;
  /** Called once deleted so the list restores focus cleanly. */
  onDeleted: (id: string) => void;
}

/**
 * Side-panel presentation of the unified event subscription editor.
 * Shares `useEventForm` and `EventFields` with the full-page editor at the Activity page's `?subscription=`.
 */
export default function EventPanelEditor({
  subscription,
  initialProvider,
  agentId,
  connections,
  decided,
  placeholders,
  ruleLimit,
  manualRuns,
  removed = false,
  onBack,
  onDeleted,
}: EventPanelEditorProps) {
  const [saved, setSaved] = useState<{
    subscription?: Subscription;
    round: number;
    focus: boolean;
  }>({
    subscription,
    round: 0,
    focus: true,
  });
  const adoptedQuery = useAllEventSubscriptions(subscription == null && saved.subscription != null);
  const live =
    subscription ??
    (saved.subscription != null
      ? adoptedQuery.data?.subscriptions.find((item) => item.id === saved.subscription?.id)
      : undefined);

  const gone =
    subscription == null &&
    saved.subscription != null &&
    adoptedQuery.data != null &&
    !adoptedQuery.isFetching &&
    live == null;

  return (
    <EventPanelBody
      key={saved.round}
      base={saved.subscription}
      live={live}
      initialProvider={initialProvider}
      agentId={agentId}
      connections={connections}
      decided={decided}
      placeholders={placeholders}
      ruleLimit={ruleLimit}
      manualRuns={manualRuns}
      removed={removed || gone}
      shouldAutoFocus={saved.focus}
      onBack={onBack}
      onDeleted={onDeleted}
      onDiscarded={() =>
        setSaved((prev) => ({
          subscription: live ?? prev.subscription,
          round: prev.round + 1,
          focus: false,
        }))
      }
      onSaved={(next, focus) =>
        setSaved((prev) => ({ subscription: next, round: prev.round + 1, focus }))
      }
    />
  );
}

function EventPanelBody({
  base,
  live,
  initialProvider,
  agentId,
  connections,
  decided,
  placeholders,
  ruleLimit,
  manualRuns,
  removed,
  shouldAutoFocus,
  onBack,
  onDeleted,
  onDiscarded,
  onSaved,
}: {
  base?: Subscription;
  live?: Subscription;
  initialProvider?: ConnectionProvider;
  agentId?: string;
  connections: readonly ConnectionChoice[];
  decided?: readonly SubscriptionActors[];
  placeholders: boolean;
  ruleLimit?: number;
  manualRuns?: boolean;
  removed: boolean;
  shouldAutoFocus: boolean;
  onBack: () => void;
  onDeleted: (id: string) => void;
  onDiscarded: () => void;
  onSaved: (subscription: Subscription, focus: boolean) => void;
}) {
  const localize = useLocalize();
  const page = useWorkspace();
  const navigate = useNavigate();
  const isSmallScreen = useDrawerViewport();
  const { setSidebarOpen } = useSidebarToggle();
  const { isAuthenticated } = useAuthContext();
  const id = useId();
  const titleId = `${id}-title`;
  const triggerHeadingId = `${id}-trigger`;
  const conditionsPanelId = `${id}-conditions-panel`;
  const deliveryPanelId = `${id}-delivery-panel`;
  const runsHeadingId = `${id}-runs`;

  const formRef = useRef<HTMLFormElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const deleteButtonRef = useRef<HTMLButtonElement>(null);
  const grantButtonRef = useRef<HTMLButtonElement>(null);
  const testButtonRef = useRef<HTMLButtonElement>(null);
  const afterSave = useRef<((saved?: Subscription) => void) | null>(null);
  const cancelPendingLeave = useRef<(() => void) | null>(null);

  const [pendingLeave, setPendingLeave] = useState<{
    go: (saved?: Subscription) => void;
    cancel?: () => void;
    reason?: 'restore';
  } | null>(null);
  const [conditionsOpen, setConditionsOpen] = useState(false);
  const [deliveryOpen, setDeliveryOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [grantOpen, setGrantOpen] = useState(false);
  const [testOpen, setTestOpen] = useState(false);

  const canWrite = useHasAccess({
    permissionType: PermissionTypes.AGENT_EVENTS,
    permission: Permissions.CREATE,
  });
  const isNew = base == null;
  const readOnly = !isNew && !canWrite;

  const agents = useAgentsMap({ isAuthenticated, enabled: isAuthenticated });
  const agentItems = useMemo(
    () =>
      Object.entries(agents ?? {}).map(([value, agent]) => ({
        value,
        label: agent?.name || value,
      })),
    [agents],
  );

  const f = useEventForm({
    subscription: base,
    live,
    initialProvider,
    initialAgentId: agentId,
    connections,
    decided,
    placeholders,
    ruleLimit,
    onDone: (done) => {
      cancelPendingLeave.current = null;
      const next = afterSave.current;
      afterSave.current = null;
      onSaved(done, next == null && !isNew);
      if (isNew) {
        (next ?? onBack)(done);
        return;
      }
      next?.(done);
    },
    onFailed: () => {
      afterSave.current = null;
      cancelPendingLeave.current?.();
      cancelPendingLeave.current = null;
    },
  });

  const current = f.current;
  const { grant } = f;
  const grantState = grant.data?.state;
  const grantWarningKey = grant.data != null ? grantWarning(grant.data) : undefined;
  const isAsApproved = current != null && runsAsApproved(current, grantState);

  useEffect(() => {
    const heading = headingRef.current;
    if (!shouldAutoFocus || heading == null) {
      return;
    }
    const blocker = heading.closest<HTMLElement>('[inert]');
    if (blocker == null) {
      heading.focus();
      return;
    }
    let frame = 0;
    const observer = new MutationObserver(() => {
      if (blocker.hasAttribute('inert')) {
        return;
      }
      observer.disconnect();
      frame = requestAnimationFrame(() => headingRef.current?.focus());
    });
    observer.observe(blocker, { attributes: true, attributeFilter: ['inert'] });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [shouldAutoFocus]);

  useEffect(() => {
    if (f.hasConditionsError) {
      setConditionsOpen(true);
    }
  }, [f.hasConditionsError]);

  useEffect(() => {
    if (f.hasDeliveryError) {
      setDeliveryOpen(true);
    }
  }, [f.hasDeliveryError]);

  const unsaved = f.isDirty && !readOnly;
  useSaveShortcut(formRef, page || !readOnly, readOnly || f.isSaving || removed, page, sectionRef);
  useUnloadGuard(unsaved);

  const registerGuard = useCallback((go: () => void, onCancel?: () => void, reason?: 'restore') => {
    setPendingLeave({ go: () => go(), cancel: onCancel, reason });
  }, []);
  const guardId = useRegisterLeaveGuard(unsaved, registerGuard, { panel: true });
  const askOtherLeaveGuards = useAskOtherLeaveGuards(guardId);

  let saveState: SaveState = 'saved';
  if (readOnly) {
    saveState = 'view';
  } else if (f.isSaving) {
    saveState = 'saving';
  } else if (f.saveError != null) {
    saveState = 'failed';
  } else if (f.isDirty) {
    saveState = 'unsaved';
  } else if (isNew) {
    saveState = 'new';
  }

  const guardMove = (go: (savedSub?: Subscription) => void) => {
    if (unsaved) {
      setPendingLeave({ go });
      return;
    }
    go();
  };

  const expandToFullPage = (savedSub?: Subscription) => {
    const targetId = savedSub?.id ?? (current != null && !isNew ? current.id : 'new');
    const search = new URLSearchParams({ subscription: targetId });
    if (targetId === 'new') {
      if (initialProvider != null) {
        search.set('provider', initialProvider);
      }
      if (f.agentId !== '') {
        search.set('agent', f.agentId);
      }
    }
    askOtherLeaveGuards(() => {
      onBack();
      const destination = activityHref(search.toString());
      if (isSmallScreen) {
        setSidebarOpen(false, () => navigate(destination));
        return;
      }
      navigate(destination);
    });
  };

  const insertPlaceholder = (placeholder: string) => {
    const field = promptRef.current;
    const start = field?.selectionStart ?? f.prompt.length;
    const end = field?.selectionEnd ?? f.prompt.length;
    f.setPrompt(f.prompt.slice(0, start) + placeholder + f.prompt.slice(end));
    requestAnimationFrame(() => {
      field?.focus();
      const at = start + placeholder.length;
      field?.setSelectionRange(at, at);
    });
  };

  const derivedTitle =
    f.events.length > 0
      ? subscriptionTitle({ events: f.events }, localize)
      : localize('com_ui_automations_new');
  const headerTitle =
    current != null && !isNew ? subscriptionTitle(current, localize) : derivedTitle;
  const heading = localize(isNew ? 'com_ui_events_add' : 'com_ui_events_edit');
  const agentName = agents?.[f.agentId]?.name || localize('com_ui_agent');

  const activeSubtitle = () => {
    if (current == null || isNew) {
      return localize('com_ui_automations_starts_on_create');
    }
    if (f.replacing) return localize('com_ui_events_connection_gone');
    if (current.suspended != null) {
      return localize(
        current.suspended.failures === 1
          ? 'com_ui_automations_paused_failures_one'
          : 'com_ui_automations_paused_failures_other',
        { count: current.suspended.failures },
      );
    }
    if (!current.enabled) {
      return localize('com_ui_schedule_paused');
    }
    return localize('com_ui_automations_listening');
  };

  return (
    <section
      ref={sectionRef}
      aria-labelledby={titleId}
      data-testid="automations-event-panel-editor"
      className="flex h-full w-full flex-col overflow-hidden pt-2"
    >
      <div className="flex items-center gap-2 px-3 pb-3">
        <BackButton
          ref={backButtonRef}
          labelKey="com_ui_schedule_back"
          onClick={() => guardMove(onBack)}
        />
        <h2
          ref={headingRef}
          id={titleId}
          tabIndex={-1}
          className="text-text-primary min-w-0 flex-1 truncate text-sm font-semibold outline-hidden"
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
          event.preventDefault();
          event.stopPropagation();
          if (!removed) {
            f.submit();
          }
        }}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-3 pb-4">
          {f.saveError != null && (
            <Alert variant="error">
              <div className="flex items-center justify-between gap-2">
                <span>{f.saveError}</span>
                <Button type="button" variant="ghost" size="xs" onClick={f.dismissSaveError}>
                  {localize('com_ui_close')}
                </Button>
              </div>
            </Alert>
          )}
          {f.toggleError != null && (
            <Alert variant="error">
              <div className="flex items-center justify-between gap-2">
                <span>{f.toggleError}</span>
                <Button type="button" variant="ghost" size="xs" onClick={f.clearToggleError}>
                  {localize('com_ui_close')}
                </Button>
              </div>
            </Alert>
          )}
          {removed && (
            <Alert variant="warning">
              {localize('com_ui_automations_event_not_found_description')}
            </Alert>
          )}
          {!isNew && current?.suspended != null && (
            <Alert variant="warning">
              {localize('com_ui_events_suspended_failures', { 0: current.suspended.failures })}
            </Alert>
          )}
          {!isNew && current != null && grantWarningKey != null && (
            <Alert
              variant={isAsApproved ? 'info' : 'warning'}
              role={isAsApproved ? 'note' : 'alert'}
            >
              <div className="flex items-center justify-between gap-2">
                <span>{localize(grantWarningKey)}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={removed || f.toggling || f.isSaving}
                  onClick={() => setGrantOpen(true)}
                >
                  {localize('com_ui_events_grant_title')}
                </Button>
              </div>
            </Alert>
          )}

          {current?.madeBy === 'agent' && <EventFollowed subscription={current} />}

          <section
            aria-labelledby={triggerHeadingId}
            data-agent-event-trigger={page ? '' : undefined}
            className="flex flex-col gap-2.5"
          >
            <Label id={triggerHeadingId} variant={page ? 'field' : 'section'}>
              {localize('com_ui_automations_trigger')}
            </Label>
            <fieldset disabled={readOnly || f.isSaving} className="contents">
              <EventConnectionField id={id} f={f} portal={true} agentField={page} />
              <EventTypeField f={f} disabled={readOnly || f.isSaving} agentField={page} />
            </fieldset>
            <div className="flex flex-col gap-2">
              <Button
                type="button"
                variant="disclosure-line"
                data-agent-field={page ? 'conditions' : undefined}
                aria-expanded={conditionsOpen}
                aria-controls={conditionsPanelId}
                onClick={() => setConditionsOpen((open) => !open)}
                className="w-full justify-between"
              >
                <span className={page ? 'text-start whitespace-normal' : 'shrink-0'}>
                  {localize('com_ui_events_conditions')}
                </span>
                <span
                  className={cn(
                    'text-text-secondary flex min-w-0 items-center gap-1 text-xs font-normal',
                    page ? 'justify-between' : 'ms-2',
                  )}
                >
                  <span className="truncate">{f.conditionsSummaryText}</span>
                  <ChevronDown
                    className={cn(
                      'size-3.5 shrink-0 transition-transform motion-reduce:transition-none',
                      conditionsOpen && 'rotate-180',
                    )}
                    aria-hidden="true"
                  />
                </span>
              </Button>
              {conditionsOpen && (
                <div id={conditionsPanelId} className="border-border-light rounded-lg border p-3">
                  <fieldset disabled={readOnly || f.isSaving} className="contents">
                    <EventConditionsFields id={id} f={f} portal={true} />
                  </fieldset>
                </div>
              )}
            </div>
          </section>

          <fieldset disabled={readOnly || f.isSaving} className="contents">
            <div data-agent-field={page ? '' : undefined} className="flex min-w-0 flex-col gap-1.5">
              {isNew ? (
                <>
                  <Label htmlFor={`${id}-agent`} variant={page ? 'field' : 'section'}>
                    {localize('com_ui_agent')}
                    {page && <Required />}
                  </Label>
                  <ControlCombobox
                    selectedValue={f.agentId}
                    displayValue={agentItems.find((item) => item.value === f.agentId)?.label ?? ''}
                    selectPlaceholder={localize('com_ui_select_agent')}
                    searchPlaceholder={localize('com_agents_search_name')}
                    setValue={f.setAgentId}
                    items={agentItems}
                    ariaLabel={localize('com_ui_agent')}
                    selectId={`${id}-agent`}
                    isCollapsed={false}
                    showCarat={true}
                    placement="bottom-start"
                    portal={true}
                    matchTriggerWidth={true}
                    variant="field"
                  />
                </>
              ) : (
                <>
                  <Label id={`${id}-agent-label`} variant={page ? 'field' : 'section'}>
                    {localize('com_ui_agent')}
                  </Label>
                  <div
                    role="group"
                    aria-labelledby={`${id}-agent-label`}
                    className="border-border-light bg-surface-secondary text-text-secondary flex h-10 w-full items-center rounded-xl border px-3 text-sm"
                  >
                    <span className="truncate">{agentName}</span>
                  </div>
                </>
              )}
            </div>

            <div
              data-agent-field={page ? 'prompt' : undefined}
              className="flex min-w-0 flex-col gap-1.5"
            >
              <Label htmlFor={`${id}-prompt`} variant={page ? 'field' : 'section'}>
                {localize('com_ui_events_prompt')}
                {page && <Required />}
              </Label>
              <Textarea
                ref={promptRef}
                id={`${id}-prompt`}
                value={f.prompt}
                rows={page ? 3 : 4}
                onChange={(event) => f.setPrompt(event.target.value)}
                aria-required={true}
                aria-describedby={`${id}-prompt-note`}
              />
              <p id={`${id}-prompt-note`} className="text-text-secondary text-xs">
                {localize(
                  current?.madeBy === 'agent'
                    ? 'com_ui_events_prompt_note_followed'
                    : 'com_ui_events_prompt_note',
                )}
              </p>
              {placeholders && (
                <Placeholders
                  menuId={`${id}-fields`}
                  provider={f.provider}
                  events={f.events}
                  prompt={f.prompt}
                  onInsert={insertPlaceholder}
                  portal={true}
                />
              )}
            </div>
          </fieldset>

          {(f.offersProject || f.hasDeliveryExtras) && (
            <div
              data-agent-field={page ? 'delivery' : undefined}
              className="flex min-w-0 flex-col gap-2.5"
            >
              <Label variant={page ? 'field' : 'section'}>
                {localize('com_ui_automations_delivery')}
              </Label>
              {f.offersProject && (
                <fieldset disabled={readOnly || f.isSaving} className="contents">
                  <Project
                    id={`${id}-project`}
                    value={f.project}
                    canUse={f.canUseProjects}
                    canSelect={f.canSelectProject}
                    onChange={f.setProject}
                    portal={true}
                  />
                </fieldset>
              )}
              {f.hasDeliveryExtras && (
                <div className="flex flex-col gap-2">
                  <Button
                    type="button"
                    variant="disclosure-line"
                    aria-expanded={deliveryOpen}
                    aria-controls={deliveryPanelId}
                    onClick={() => setDeliveryOpen((open) => !open)}
                    className="w-full justify-between"
                  >
                    <span className={page ? 'text-start whitespace-normal' : 'shrink-0'}>
                      {localize('com_ui_automations_delivery_options')}
                    </span>
                    <span className="text-text-secondary ms-2 flex min-w-0 items-center gap-1 text-xs font-normal">
                      {f.deliverySummaryText !== '' && (
                        <span className="truncate">{f.deliverySummaryText}</span>
                      )}
                      <ChevronDown
                        className={cn(
                          'size-3.5 shrink-0 transition-transform motion-reduce:transition-none',
                          deliveryOpen && 'rotate-180',
                        )}
                        aria-hidden="true"
                      />
                    </span>
                  </Button>
                  {deliveryOpen && (
                    <div id={deliveryPanelId} className="border-border-light rounded-lg border p-3">
                      <fieldset disabled={readOnly || f.isSaving} className="contents">
                        <EventDeliveryFields id={id} f={f} readOnly={readOnly || f.isSaving} />
                      </fieldset>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {f.picksTools && (
            <section
              aria-labelledby={`${id}-access`}
              data-agent-field={page ? 'access' : undefined}
              className="flex min-w-0 flex-col gap-2"
            >
              <Label id={`${id}-access`} variant={page ? 'field' : 'section'}>
                {localize('com_ui_events_grant_title')}
              </Label>
              <NewEventAccess f={f} />
            </section>
          )}

          {!isNew && current != null && (
            <>
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 flex-col">
                  <Label id={`${id}-active-label`} htmlFor={`${id}-active`}>
                    {localize('com_ui_schedule_enabled')}
                  </Label>
                  <span className="text-text-secondary text-xs">{activeSubtitle()}</span>
                </div>
                <Switch
                  id={`${id}-active`}
                  checked={!f.replacing && current.enabled}
                  disabled={readOnly || removed || f.replacing || f.toggling || f.isSaving}
                  aria-busy={f.toggling}
                  aria-labelledby={`${id}-active-label`}
                  onCheckedChange={f.toggleEnabled}
                />
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  ref={grantButtonRef}
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={removed || f.toggling || f.isSaving}
                  onClick={() => setGrantOpen(true)}
                >
                  <ShieldCheck className="size-4" aria-hidden="true" />
                  {localize('com_ui_events_grant_title')}
                </Button>
                <Button
                  ref={testButtonRef}
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={removed}
                  onClick={() => setTestOpen(true)}
                >
                  <FlaskConical className="size-4" aria-hidden="true" />
                  {localize('com_ui_events_test')}
                </Button>
              </div>

              {manualRuns && !readOnly && !removed && (
                <RunNow
                  subscription={current}
                  granted={!grant.isError && grantState === 'active'}
                  disabled={f.isDirty || f.isSaving || f.toggling}
                />
              )}

              <EventAccess f={f} readOnly={readOnly} />

              <EventRecentRuns subscription={current} headingId={runsHeadingId} />
            </>
          )}
        </div>

        <EditorFooter>
          {readOnly ? (
            <div className="flex w-full items-center justify-between gap-2">
              {current != null && (
                <TooltipAnchor
                  description={localize('com_ui_delete')}
                  render={
                    <Button
                      ref={deleteButtonRef}
                      type="button"
                      variant="ghost"
                      size="icon-button-sm"
                      disabled={removed || f.toggling || f.isSaving}
                      aria-label={localize('com_ui_delete')}
                      onClick={() => setDeleting(true)}
                    >
                      <Trash2 className="text-text-destructive size-4" aria-hidden="true" />
                    </Button>
                  }
                />
              )}
              <span className="text-text-secondary ms-auto flex items-center gap-2 text-xs">
                <LockKeyhole className="size-3.5" aria-hidden="true" />
                {localize('com_agents_editor_view_only')}
              </span>
            </div>
          ) : (
            <div className="flex w-full items-center gap-2">
              {!isNew && current != null && (
                <TooltipAnchor
                  description={localize('com_ui_delete')}
                  render={
                    <Button
                      ref={deleteButtonRef}
                      type="button"
                      variant="ghost"
                      size="icon-button-sm"
                      disabled={removed || f.toggling || f.isSaving}
                      aria-label={localize('com_ui_delete')}
                      onClick={() => setDeleting(true)}
                    >
                      <Trash2 className="text-text-destructive size-4" aria-hidden="true" />
                    </Button>
                  }
                />
              )}
              <Button
                type="submit"
                form={PANEL_FORM_ID}
                variant="submit"
                size="sm"
                className="ms-auto"
                disabled={!f.canSubmit || removed}
                aria-busy={f.isSaving}
              >
                {f.isSaving && <Spinner className="size-4" aria-hidden="true" />}
                {localize(isNew ? 'com_ui_create' : 'com_ui_save')}
              </Button>
            </div>
          )}
        </EditorFooter>
      </form>

      {!isNew && current != null && (
        <>
          <DeleteDialog
            open={deleting}
            kind="event"
            id={current.id}
            name={headerTitle}
            agentId={current.agentId}
            followed={current.madeBy === 'agent'}
            triggerRef={deleteButtonRef}
            onOpenChange={setDeleting}
            onDeleted={() => onDeleted(current.id)}
          />
          {grantOpen && (
            <EventGrant
              canConfirm={canWrite}
              subscription={current}
              workspaces={f.shape.codeWorkspaces === true}
              name={headerTitle}
              onOpenChange={setGrantOpen}
              onUpdated={(updated, previousRevision) => f.syncWorkspaces(updated, previousRevision)}
              triggerRef={grantButtonRef}
            />
          )}
          <TestDialog
            subscription={current}
            open={testOpen}
            onOpenChange={setTestOpen}
            triggerRef={testButtonRef}
          />
        </>
      )}

      <LeaveHistoryGuard guardId={guardId} />

      <Leave
        isSaving={f.isSaving}
        open={pendingLeave != null}
        restoring={pendingLeave?.reason === 'restore'}
        onOpenChange={(open) => {
          if (!open) {
            pendingLeave?.cancel?.();
            setPendingLeave(null);
          }
        }}
        triggerRef={backButtonRef}
        description={localize('com_ui_automations_event_leave_desc')}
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
