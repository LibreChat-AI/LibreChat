import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { FlaskConical, LockKeyhole, ShieldCheck, Trash2 } from 'lucide-react';
import {
  Alert,
  Button,
  ControlCombobox,
  ErrorCard,
  Label,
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
import { grantWarning, runsAsApproved } from '~/components/SidePanel/Agents/Events/labels';
import { RowHead, Section, Disclosure } from '~/components/Workspace/Page/Section';
import Placeholders from '~/components/SidePanel/Agents/Events/Placeholders';
import EventGrant from '~/components/SidePanel/Agents/Events/EventGrant';
import { SaveBar, SaveButton } from '~/components/Workspace/Page/Save';
import { WorkspaceActions } from '~/components/Workspace/presentation';
import { EventDeliveryFields, EventRecentRuns } from './EventFields';
import { useSaveShortcut } from '~/components/Workspace/Page/guard';
import { useAuthContext, useHasAccess, useLocalize } from '~/hooks';
import Project from '~/components/SidePanel/Agents/Events/Project';
import TestDialog from '~/components/SidePanel/Agents/Events/Test';
import EventAccess, { NewEventAccess } from './EventAccess';
import Status from '~/components/Workspace/Page/Status';
import useAgentsMap from '~/hooks/Agents/useAgentsMap';
import Back from '~/components/Workspace/Page/Back';
import Trigger, { Results } from './Trigger';
import { subscriptionTitle } from './items';
import EventFollowed from './EventFollowed';
import { useEventForm } from './eventForm';
import DeleteDialog from './DeleteDialog';
import RunNow from './RunNow';
import '~/components/Workspace/Page/page.css';

const PAGE_FORM_ID = 'automations-event-page-form';

interface EventPageProps {
  /** Stored subscription when editing, or undefined when creating. */
  subscription?: Subscription;
  /** Optional provider preset when creating. */
  initialProvider?: ConnectionProvider;
  /** Optional agent preset when creating. */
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
  /** True when the subscription disappeared from the list while open (e.g., deleted in another tab). */
  removed?: boolean;
  /** Returns to Activity / list. */
  onLeave: () => void;
}

/**
 * Full-page (`data-page`) presentation of the unified event subscription editor.
 * Shares `useEventForm` and `EventFields` with `EventPanelEditor`, and rebases cleanly after
 * every save so background refreshes never overwrite a draft in progress.
 */
export default function EventPage({
  subscription,
  initialProvider,
  agentId,
  connections,
  decided,
  placeholders,
  ruleLimit,
  manualRuns,
  removed = false,
  onLeave,
}: EventPageProps) {
  const [saved, setSaved] = useState<{ subscription?: Subscription; round: number }>({
    subscription,
    round: 0,
  });

  return (
    <div data-workspace-wide="" data-page="">
      <EventPageBody
        key={saved.round}
        base={saved.subscription}
        live={subscription}
        round={saved.round}
        initialProvider={initialProvider}
        agentId={agentId}
        connections={connections}
        decided={decided}
        placeholders={placeholders}
        ruleLimit={ruleLimit}
        manualRuns={manualRuns}
        removed={removed}
        onLeave={onLeave}
        onSaved={(next) => setSaved((prev) => ({ subscription: next, round: prev.round + 1 }))}
      />
    </div>
  );
}

function EventPageBody({
  base,
  live,
  round,
  initialProvider,
  agentId,
  connections,
  decided,
  placeholders,
  ruleLimit,
  manualRuns,
  removed,
  onLeave,
  onSaved,
}: {
  base?: Subscription;
  live?: Subscription;
  round: number;
  initialProvider?: ConnectionProvider;
  agentId?: string;
  connections: readonly ConnectionChoice[];
  decided?: readonly SubscriptionActors[];
  placeholders: boolean;
  ruleLimit?: number;
  manualRuns?: boolean;
  removed: boolean;
  onLeave: () => void;
  onSaved: (subscription: Subscription) => void;
}) {
  const localize = useLocalize();
  const { isAuthenticated } = useAuthContext();
  const id = useId();
  const runsHeadingId = `${id}-runs`;
  const formRef = useRef<HTMLFormElement>(null);
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const deleteButtonRef = useRef<HTMLButtonElement>(null);
  const grantButtonRef = useRef<HTMLButtonElement>(null);
  const testButtonRef = useRef<HTMLButtonElement>(null);
  const afterSave = useRef<(() => void) | null>(null);
  const cancelLeave = useRef<(() => void) | null>(null);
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
    page: true,
    subscription: base,
    live,
    initialProvider,
    initialAgentId: agentId,
    connections,
    decided,
    placeholders,
    ruleLimit,
    onDone: (done) => {
      cancelLeave.current = null;
      if (isNew) {
        const next = afterSave.current ?? onLeave;
        afterSave.current = null;
        next();
        return;
      }
      onSaved(done);
      afterSave.current?.();
      afterSave.current = null;
    },
    onFailed: () => {
      afterSave.current = null;
      cancelLeave.current?.();
      cancelLeave.current = null;
    },
  });

  const current = f.current;
  const conflict = f.stale && f.isDirty && !removed;
  useEffect(() => {
    if (!f.stale || f.isDirty || f.isSaving || removed || !live) return;
    if (deleting || grantOpen || testOpen) return;
    // A clean refresh remounts this form. Wait for its pickers and portalled dialogs to close.
    const busy = () =>
      formRef.current?.querySelector('[aria-haspopup][aria-expanded="true"]') ||
      document.querySelector(
        '[role="dialog"][data-state="open"],[role="alertdialog"][data-state="open"]',
      );
    if (!busy()) {
      onSaved(live);
      return;
    }
    const observer = new MutationObserver(() => {
      if (busy()) return;
      observer.disconnect();
      onSaved(live);
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributeFilter: ['aria-expanded', 'data-state'],
    });
    return () => observer.disconnect();
  }, [f.stale, f.isDirty, f.isSaving, removed, live, onSaved, deleting, grantOpen, testOpen]);
  const delivery = !isNew || f.choice != null;
  const disabled = readOnly || f.isSaving || removed;
  const { grant } = f;
  const grantState = grant.data?.state;
  const grantWarningKey = grant.data != null ? grantWarning(grant.data) : undefined;
  const isAsApproved = current != null && runsAsApproved(current, grantState);

  useSaveShortcut(formRef, !readOnly, f.isSaving || removed);

  useEffect(() => {
    if (round > 0 && document.activeElement === document.body) {
      formRef.current?.focus();
    }
  }, [round]);

  let state: SaveState = 'saved';
  if (readOnly) {
    state = 'view';
  } else if (f.isSaving) {
    state = 'saving';
  } else if (f.saveError != null) {
    state = 'failed';
  } else if (f.isDirty) {
    state = 'unsaved';
  } else if (isNew) {
    state = 'new';
  }

  const saveLabel = localize(isNew ? 'com_ui_create' : 'com_ui_save');
  const heading = localize(isNew ? 'com_ui_events_add' : 'com_ui_events_edit');
  const derivedTitle =
    f.events.length > 0
      ? subscriptionTitle({ events: f.events }, localize)
      : localize('com_ui_automations_new');
  const title = current != null && !isNew ? subscriptionTitle(current, localize) : derivedTitle;
  const agentName = agents?.[f.agentId]?.name || localize('com_ui_agent');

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

  return (
    <>
      <Back
        parent={localize('com_ui_automations')}
        backLabel={localize('com_ui_schedule_back')}
        name={title}
        unsaved={f.isDirty && !readOnly}
        canSave={f.canSubmit && !removed}
        isSaving={f.isSaving}
        description={localize('com_ui_automations_event_leave_desc')}
        onLeave={onLeave}
        onSaveAndLeave={(leave, cancel) => {
          afterSave.current = leave;
          cancelLeave.current = cancel ?? null;
          formRef.current?.requestSubmit();
        }}
      />
      <WorkspaceActions>
        <Status state={state} className="sr-only" />
        {!isNew && current != null && (
          <TooltipAnchor
            description={localize('com_ui_delete')}
            render={
              <Button
                ref={deleteButtonRef}
                type="button"
                variant="outline"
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
        {readOnly ? (
          <span className="text-text-secondary flex shrink-0 items-center gap-2 text-sm">
            <LockKeyhole className="size-4" aria-hidden="true" />
            {localize('com_agents_editor_view_only')}
          </span>
        ) : (
          <SaveButton
            label={saveLabel}
            formId={PAGE_FORM_ID}
            saving={f.isSaving}
            disabled={!f.canSubmit || removed}
          />
        )}
      </WorkspaceActions>

      {f.saveError != null && !conflict && (
        <div data-page-banner="">
          <ErrorCard message={f.saveError} onDismiss={f.dismissSaveError} />
        </div>
      )}
      {f.toggleError != null && (
        <div data-page-banner="">
          <ErrorCard message={f.toggleError} onDismiss={f.clearToggleError} />
        </div>
      )}
      {conflict && live && (
        <div data-page-banner="">
          <Alert variant="warning">
            <div className="flex flex-wrap items-center justify-between gap-2">
              {localize('com_ui_trigger_stale')}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-auto min-h-9 max-w-full whitespace-normal"
                onClick={() => onSaved(live)}
              >
                {localize('com_ui_trigger_latest')}
              </Button>
            </div>
          </Alert>
        </div>
      )}
      {removed && (
        <div data-page-banner="">
          <Alert variant="warning">
            {localize('com_ui_automations_event_not_found_description')}
          </Alert>
        </div>
      )}
      {!isNew && current?.suspended != null && (
        <div data-page-banner="">
          <Alert variant="warning">
            {localize('com_ui_events_suspended_failures', { 0: current.suspended.failures })}
          </Alert>
        </div>
      )}
      {!isNew && current != null && grantWarningKey != null && (
        <div data-page-banner="">
          <Alert variant={isAsApproved ? 'info' : 'warning'} role={isAsApproved ? 'note' : 'alert'}>
            <div className="flex items-center justify-between gap-2">
              <span>{localize(grantWarningKey)}</span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={f.stale || removed || f.toggling || f.isSaving}
                onClick={() => setGrantOpen(true)}
              >
                {localize('com_ui_events_grant_title')}
              </Button>
            </div>
          </Alert>
        </div>
      )}

      <div data-page-panes="" data-testid="automations-event-page-editor">
        <form
          ref={formRef}
          tabIndex={-1}
          id={PAGE_FORM_ID}
          noValidate={true}
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            if (!disabled) {
              f.submit();
            }
          }}
          aria-label={heading}
          data-page-form=""
        >
          <div data-page-side="" className="px-4 py-6 wrap-anywhere md:px-6">
            {current?.madeBy === 'agent' && <EventFollowed subscription={current} />}
            <Section title={localize('com_ui_automations_trigger')}>
              <Trigger id={id} f={f} disabled={disabled} connections={connections} />
            </Section>
            <fieldset disabled={disabled} className="contents">
              <Section title={localize('com_ui_agent')}>
                {isNew ? (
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
                ) : (
                  <div
                    role="group"
                    aria-label={localize('com_ui_agent')}
                    className="border-border-light bg-surface-secondary text-text-secondary flex h-10 w-full items-center rounded-xl border px-3 text-sm"
                  >
                    <span className="truncate">{agentName}</span>
                  </div>
                )}
              </Section>

              <Section title={localize('com_ui_events_prompt')}>
                <div className="flex flex-col gap-2">
                  <Label htmlFor={`${id}-prompt`} className="sr-only">
                    {localize('com_ui_events_prompt')}
                  </Label>
                  <Textarea
                    ref={promptRef}
                    id={`${id}-prompt`}
                    value={f.prompt}
                    rows={isNew ? 5 : 3}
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
              </Section>

              {delivery &&
                f.groups &&
                f.group &&
                !(current?.madeBy === 'agent' && f.group.only) && (
                  <Section title={localize('com_ui_automations_delivery')}>
                    <Results id={id} f={f} disabled={disabled} />
                  </Section>
                )}
            </fieldset>
            {delivery && (f.offersProject || f.hasDeliveryExtras) && (
              <Disclosure
                title={localize('com_insights_more')}
                invalid={f.interval === undefined || f.choosing}
              >
                <fieldset disabled={disabled} className="contents">
                  <div className="flex flex-col gap-4">
                    {f.offersProject && (
                      <Project
                        id={`${id}-project`}
                        value={f.project}
                        canUse={f.canUseProjects}
                        canSelect={f.canSelectProject}
                        onChange={f.setProject}
                        portal={true}
                      />
                    )}
                    {f.hasDeliveryExtras && (
                      <EventDeliveryFields id={id} f={f} readOnly={disabled} page />
                    )}
                  </div>
                </fieldset>
              </Disclosure>
            )}

            {f.picksTools && (
              <Section title={localize('com_ui_events_grant_title')}>
                <NewEventAccess f={f} />
              </Section>
            )}

            {!isNew && current != null && (
              <Section title={localize('com_ui_schedule_state')}>
                <div className="flex flex-col gap-4">
                  <RowHead id={`${id}-active-label`} label={localize('com_ui_schedule_enabled')}>
                    <Switch
                      id={`${id}-active`}
                      checked={!f.replacing && current.enabled}
                      disabled={
                        f.stale || readOnly || removed || f.replacing || f.toggling || f.isSaving
                      }
                      aria-busy={f.toggling}
                      aria-labelledby={`${id}-active-label`}
                      onCheckedChange={f.toggleEnabled}
                    />
                  </RowHead>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      ref={grantButtonRef}
                      className="h-auto min-h-9 max-w-full whitespace-normal"
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={f.stale || removed || f.toggling || f.isSaving}
                      onClick={() => setGrantOpen(true)}
                    >
                      <ShieldCheck className="size-4" aria-hidden="true" />
                      {localize('com_ui_events_grant_title')}
                    </Button>
                    <Button
                      ref={testButtonRef}
                      className="h-auto min-h-9 max-w-full whitespace-normal"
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

                  <EventRecentRuns subscription={current} headingId={runsHeadingId} page />
                </div>
              </Section>
            )}
          </div>
        </form>
      </div>

      {!readOnly && (
        <SaveBar>
          <SaveButton
            label={saveLabel}
            formId={PAGE_FORM_ID}
            saving={f.isSaving}
            disabled={!f.canSubmit || removed}
            thumb={true}
          />
        </SaveBar>
      )}

      {!isNew && current != null && (
        <>
          <DeleteDialog
            open={deleting}
            kind="event"
            id={current.id}
            name={title}
            agentId={current.agentId}
            followed={current.madeBy === 'agent'}
            triggerRef={deleteButtonRef}
            onOpenChange={setDeleting}
            onDeleted={onLeave}
          />
          {grantOpen && (
            <EventGrant
              canConfirm={canWrite && !f.stale && !removed}
              subscription={current}
              workspaces={f.shape.codeWorkspaces === true}
              name={title}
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
    </>
  );
}
