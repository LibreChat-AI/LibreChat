import { useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { Alert } from '@librechat/client';
import { LockKeyhole } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import type { TSchedule } from 'librechat-data-provider';
import type { SaveState } from '~/components/Workspace/Page/Status';
import { leaveGuardAtom, useSaveShortcut } from '~/components/Workspace/Page/guard';
import { SaveButton, SaveBar } from '~/components/Workspace/Page/Save';
import { WorkspaceActions } from '~/components/Workspace/presentation';
import Failed from '~/components/Workspace/Page/Failed';
import Status from '~/components/Workspace/Page/Status';
import ScheduleMCPRecovery from './ScheduleMCPRecovery';
import Back from '~/components/Workspace/Page/Back';
import { useLocalize, useHasAccess } from '~/hooks';
import useScheduleActions from './actions';
import useScheduleView from './view';
import useScheduleForm from './form';
import { FORM_ID } from './values';
import OfflineObo from './OfflineObo';
import Overview from './Overview';
import Timing from './Timing';
import Fields from './Fields';
import Tools from './Tools';
import Menu from './Menu';
import '~/components/Workspace/Page/page.css';

interface SchedulePageProps {
  /** The stored schedule, or `undefined` for one that is not stored yet. */
  schedule?: TSchedule;
  /** Optional preset agent id when creating from an agent context. */
  agentId?: string;
  /** Whether the sidebar's consent surface is on for this deployment. */
  consentEnabled: boolean;
  /** Returns to the list. */
  onLeave: () => void;
}

/** A schedule's page, to create it, edit it and, for whoever may not write, to read it:
 *  the same page without Save. The form follows the schedule it was opened with, so a poll
 *  refreshing the list never rewrites what is being typed; a save starts it afresh from
 *  what the server stored. */
export default function SchedulePage({
  schedule,
  agentId,
  consentEnabled,
  onLeave,
}: SchedulePageProps) {
  const [saved, setSaved] = useState<{ schedule?: TSchedule; round: number }>({
    schedule,
    round: 0,
  });
  return (
    <div data-workspace-wide="" data-page="">
      <ScheduleEditor
        key={saved.round}
        base={saved.schedule}
        live={schedule}
        agentId={agentId}
        consentEnabled={consentEnabled}
        onLeave={onLeave}
        onSaved={(next) => setSaved((prev) => ({ schedule: next, round: prev.round + 1 }))}
      />
    </div>
  );
}

function ScheduleEditor({
  base,
  live,
  agentId,
  consentEnabled,
  onLeave,
  onSaved,
}: {
  base?: TSchedule;
  live?: TSchedule;
  agentId?: string;
  consentEnabled: boolean;
  onLeave: () => void;
  onSaved: (schedule: TSchedule) => void;
}) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const guard = useAtomValue(leaveGuardAtom);
  const formRef = useRef<HTMLFormElement>(null);
  const afterSave = useRef<(() => void) | null>(null);
  const cancelLeave = useRef<(() => void) | null>(null);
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
      cancelLeave.current = null;
      if (isNew) {
        /* A save asked for by a move away goes there; a plain Create returns to the list.
           The fields were locked while it was created, so nothing typed since is lost. */
        const next = afterSave.current ?? onLeave;
        afterSave.current = null;
        next();
        return;
      }
      /* Every landed save starts the editor afresh, a consent-only one too: it keeps the
         revision but spends the authorization choice, which would otherwise stay unsaved. */
      if (done != null) {
        onSaved(done);
      }
      afterSave.current?.();
      afterSave.current = null;
    },
    /* A close queued from the leave prompt belongs to that attempt: once it was rejected or
       failed, a later ordinary save must not leave the page. */
    onFailed: () => {
      afterSave.current = null;
      cancelLeave.current?.();
      cancelLeave.current = null;
    },
  });
  const {
    form: {
      reset,
      watch,
      formState: { isDirty, isSubmitted, errors },
    },
  } = f;
  const name = watch('name');
  const invalid = isSubmitted && Object.keys(errors).length > 0;

  /** The page reads its state from the stored schedule, which the list keeps current. */
  const current = live ?? base;
  const view = useScheduleView(current ?? PLACEHOLDER);
  const actions = useScheduleActions(current ?? PLACEHOLDER, (updated) => f.adopt(updated));
  const agentNames = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(view.agentsMap ?? {}).map(([id, agent]) => [id, agent?.name || id]),
      ),
    [view.agentsMap],
  );

  const busy = f.isLoading || actions.toggling;

  useSaveShortcut(formRef, !readOnly, busy);

  let state: SaveState = 'saved';
  if (readOnly) {
    state = 'view';
  } else if (f.isLoading) {
    state = 'saving';
  } else if (f.failed) {
    state = 'failed';
  } else if (invalid) {
    state = 'invalid';
  } else if (isDirty || (f.authorization.enabled && f.authorization.unsaved)) {
    state = 'unsaved';
  } else if (isNew) {
    state = 'new';
  }
  const saveLabel = localize(isNew ? 'com_ui_create' : 'com_ui_save');
  /** An authorization chosen alone is something to save, though no field of the form moved. */
  const pending = isDirty || (f.authorization.enabled && f.authorization.unsaved);
  const saveDisabled = !f.canSubmit || actions.toggling || (!isNew && !pending);
  const heading = localize(isNew ? 'com_ui_schedule_new' : 'com_ui_schedule_edit');
  const canInspectConsent = !isNew && (consentEnabled || base?.hasMCPConsent === true);

  return (
    <>
      <Back
        parent={localize('com_ui_automations')}
        backLabel={localize('com_ui_schedule_back')}
        name={base?.name || name || localize('com_ui_schedule_new')}
        unsaved={pending && !readOnly}
        description={localize('com_ui_schedule_leave_desc')}
        onLeave={onLeave}
        onSaveAndLeave={(leave, cancel) => {
          afterSave.current = leave;
          cancelLeave.current = cancel ?? null;
          formRef.current?.requestSubmit();
        }}
      />
      <WorkspaceActions>
        {/* Not shown: Save and the messages carry it. It stays as the live region that tells
          a screen reader the schedule is saving, saved or not saved. */}
        <Status state={state} className="sr-only" />
        {current != null && !isNew && (
          <Menu
            schedule={current}
            canWrite={canWrite}
            canInspectConsent={canInspectConsent}
            dirty={isDirty && !readOnly}
            busy={busy}
            actions={actions}
            onDiscard={() => reset()}
            onDeleted={onLeave}
          />
        )}
        {readOnly ? (
          <span className="text-text-secondary flex items-center gap-2 text-sm max-sm:hidden">
            <LockKeyhole className="size-4" aria-hidden="true" />
            {localize('com_agents_editor_view_only')}
          </span>
        ) : (
          <SaveButton
            label={saveLabel}
            formId={FORM_ID}
            saving={f.isLoading}
            disabled={saveDisabled}
          />
        )}
      </WorkspaceActions>
      {f.failed && <Failed formId={FORM_ID} onDismiss={f.dismissFailure} />}
      {f.mcpRecoveryOutcomes.length > 0 && (
        <div data-page-banner="">
          <Alert variant="warning">
            <ScheduleMCPRecovery
              outcomes={f.mcpRecoveryOutcomes}
              fallbackAgentId={base?.agent_id ?? f.values.selectedAgentId}
              agentNames={f.agents.names}
              onOpenAgent={(ownerId) => {
                /* The failed save left its edits in the form: leaving for the agent asks first. */
                const go = () => navigate(`/c/new?agent_id=${encodeURIComponent(ownerId)}`);
                if (guard) {
                  guard(go);
                } else {
                  go();
                }
              }}
            />
          </Alert>
        </div>
      )}
      <div data-page-panes="">
        <form
          ref={formRef}
          id={FORM_ID}
          /* Fields validate through the form and say so beside their label; the browser's
             own bubble would cover that message. */
          noValidate={true}
          onSubmit={(event) => {
            if (f.isLoading) {
              event.preventDefault();
              return;
            }
            if (actions.toggling) {
              event.preventDefault();
              afterSave.current = null;
              cancelLeave.current?.();
              cancelLeave.current = null;
              return;
            }
            void f.submit(event);
          }}
          aria-label={heading}
          data-page-form=""
        >
          {/* A schedule its viewer may not change is the same page with every control off, and
             so is one while it saves: a save that lands leaves a new schedule and starts a stored
             one afresh from what the server kept, so an edit typed meanwhile would be lost. */}
          <fieldset disabled={readOnly || f.isLoading} className="contents">
            <div data-page-columns="">
              <div data-page-main="">
                <Fields f={f} />
              </div>
              <div data-page-side="">
                <Timing f={f} />
                <Tools f={f} />
                {current != null && !isNew && (
                  <>
                    <OfflineObo scheduleId={current.id} canWrite={canWrite} />
                    <Overview
                      schedule={current}
                      canWrite={canWrite}
                      saving={f.isLoading}
                      nextRun={view.nextRun}
                      rowState={view.rowState}
                      agentNames={agentNames}
                      actions={actions}
                    />
                  </>
                )}
              </div>
            </div>
          </fieldset>
        </form>
      </div>
      {!readOnly && (
        <SaveBar>
          <SaveButton
            label={saveLabel}
            formId={FORM_ID}
            saving={f.isLoading}
            disabled={saveDisabled}
            thumb={true}
          />
        </SaveBar>
      )}
    </>
  );
}

/** Hooks run for a schedule that is not stored yet too; this gives them something inert. */
const PLACEHOLDER = {
  id: '',
  name: '',
  prompt: '',
  agent_id: '',
  cadence: { frequency: 'daily', hour: 9, minute: 0 },
  timezone: 'UTC',
  target: 'new',
  enabled: false,
  configRevision: 0,
  runCount: 0,
  failureCount: 0,
} as TSchedule;
