import { useId, useRef, useMemo, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { Link, useNavigate } from 'react-router-dom';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { Chip, Switch, Spinner, DropdownPopup } from '@librechat/client';
import { Play, Clock, Trash, Pencil, Ellipsis, TriangleAlert } from 'lucide-react';
import type { TSchedule } from 'librechat-data-provider';
import type { StepSummary } from '~/components/SidePanel/Agents/Events/steps';
import type { ScheduleRowTone } from './state';
import Pipeline from '~/components/SidePanel/Agents/Events/Pipeline';
import ScheduleMCPRecovery from './ScheduleMCPRecovery';
import { useLocalize, useHasAccess } from '~/hooks';
import { cn, rowActionClasses } from '~/utils';
import DeleteSchedule from './DeleteSchedule';
import ScheduleDialog from './ScheduleDialog';
import useScheduleActions from './actions';
import useScheduleView from './view';
import Consent from './Consent';

interface ScheduleCardProps {
  consentEnabled?: boolean;
  schedule: TSchedule;
  /** Resolved by the panel, which holds ONE project-name lookup for the whole list. */
  projectName?: string | null;
  /**
   * Draws the schedule as its pipeline, the way Automations lists every kind of automation:
   * the trigger (its cadence), what it asks, where it goes, and what its runs may use. Each
   * step opens the dialog that changes it.
   */
  pipeline?: boolean;
  /**
   * Where there is room for the schedule's page, such as the Automations page, editing opens it
   * through this instead of the dialog, which stays for the narrow agent builder.
   */
  onEdit?: (schedule: TSchedule) => void;
}

/**
 * A schedule's pipeline: its cadence is the trigger, its prompt the input, its project (or a
 * new chat each time) the conversation, and its authorization what its runs may use.
 */
export function scheduleSteps(
  schedule: Pick<TSchedule, 'hasMCPConsent'>,
  cadence: string,
  projectName: string | null | undefined,
  consentEnabled: boolean,
): StepSummary[] {
  let tools: StepSummary = { step: 'tools', key: 'com_ui_events_step_tools_agent' };
  if (consentEnabled) {
    tools =
      schedule.hasMCPConsent === true
        ? { step: 'tools', key: 'com_ui_events_step_tools_allowed' }
        : { step: 'tools', key: 'com_ui_events_needs_grant', warning: true };
  }
  return [
    { step: 'source', text: cadence },
    { step: 'input', key: 'com_ui_events_step_input_plain' },
    projectName
      ? { step: 'conversation', text: projectName }
      : { step: 'conversation', key: 'com_ui_automations_schedule_new_chat' },
    tools,
  ];
}

const TRAILING_TONE: Record<ScheduleRowTone, string> = {
  running: 'text-text-secondary',
  paused: 'text-text-secondary',
  warning: 'text-status-warning',
  error: 'text-status-error',
};

/**
 * The row's state, in the margin. A dot for the two states the clock owns, filled
 * while the schedule is running to its cadence and hollow while it is paused, and a
 * triangle for the two that want their owner: the shape changes with the meaning, so
 * the marker does not rest on colour alone.
 */
function StateMarker({ tone }: { tone: ScheduleRowTone }) {
  if (tone === 'error' || tone === 'warning') {
    return (
      <TriangleAlert
        aria-hidden="true"
        className={cn(
          'mt-0.5 size-3.5 shrink-0',
          tone === 'error' ? 'text-status-error' : 'text-status-warning',
        )}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        'mt-1.5 size-2 shrink-0 rounded-full',
        tone === 'running' ? 'bg-status-success' : 'border-border-heavy border',
      )}
    />
  );
}

/**
 * What the state means, at the end of the title line: when the next run lands, or
 * the one word that explains why none is coming. When a previous run has a
 * conversation, keep its navigation available alongside the current state.
 */
function TrailingState({
  label,
  tone,
  nextRun,
  conversationId,
  onOpenRun,
  openRunLabel,
}: {
  label: string | null;
  tone: ScheduleRowTone;
  nextRun: { relative: string; full: string } | null;
  conversationId?: string;
  onOpenRun: () => void;
  openRunLabel: string;
}) {
  if (label == null && nextRun == null) {
    return null;
  }

  const content =
    label != null ? (
      label
    ) : (
      <>
        {/* The bare time is what the eye needs; the sentence is what a screen
            reader needs, since "Mon 9:00 AM" alone does not say which run. */}
        <span aria-hidden="true">{nextRun?.relative}</span>
        <span className="sr-only">{nextRun?.full}</span>
      </>
    );
  const className = cn('shrink-0 text-xs', TRAILING_TONE[tone]);

  if (conversationId == null || conversationId === '') {
    return <span className={className}>{content}</span>;
  }

  return (
    <button
      type="button"
      title={openRunLabel}
      aria-label={label == null ? openRunLabel : `${label}: ${openRunLabel}`}
      onClick={onOpenRun}
      className={cn(
        className,
        'focus-visible:ring-text-primary rounded-sm hover:underline focus-visible:ring-2 focus-visible:outline-hidden',
      )}
    >
      {content}
    </button>
  );
}

export default function ScheduleCard({
  schedule,
  projectName,
  consentEnabled,
  pipeline = false,
  onEdit,
}: ScheduleCardProps) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { agentName, cadenceText, nextRun, rowState, agentsMap } = useScheduleView(schedule);
  const { outcomes, disabledLabel, toggle, toggling, runNow, running } =
    useScheduleActions(schedule);
  const agentNames = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(agentsMap ?? {}).map(([id, agent]) => [id, agent?.name || id]),
      ),
    [agentsMap],
  );
  // Enable/disable, run-now, edit and delete all hit CREATE-gated routes, so a
  // USE-only viewer sees a read-only card instead of controls that 403.
  const canWrite = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.CREATE,
  });

  const menuId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  const [consentOpen, setConsentOpen] = useState(false);
  const consentButtonRef = useRef<HTMLButtonElement>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  /** The pipeline chip a dialog was opened from, for focus to return to; null from the menu. */
  const chipRef = useRef<HTMLButtonElement | null>(null);
  const deleteButtonRef = useRef<HTMLButtonElement>(null);

  const canInspectConsent = consentEnabled || schedule.hasMCPConsent === true;

  const dropdownItems = useMemo(
    () => [
      ...(canInspectConsent
        ? [
            {
              label: localize('com_ui_schedule_consent_title'),
              onClick: () => {
                chipRef.current = null;
                setConsentOpen(true);
              },
              ariaHasPopup: 'dialog' as const,
              hideOnClick: false,
              ref: consentButtonRef,
              render: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
                <button {...props} />
              ),
            },
          ]
        : []),
      ...(canWrite
        ? [
            {
              label: localize('com_ui_schedule_run_now'),
              onClick: () => runNow(() => setMenuOpen(false)),
              hideOnClick: false,
              disabled: running,
              icon: running ? (
                <Spinner className="size-4" />
              ) : (
                <Play className="icon-sm text-text-primary me-2" aria-hidden="true" />
              ),
            },
            {
              label: localize('com_ui_edit'),
              onClick: () => {
                chipRef.current = null;
                if (onEdit) onEdit(schedule);
                else setEditOpen(true);
              },
              icon: <Pencil className="icon-sm text-text-primary me-2" aria-hidden="true" />,
              ariaHasPopup: onEdit ? undefined : ('dialog' as const),
              hideOnClick: onEdit != null,
              ref: editButtonRef,
              render: (props) => <button {...props} />,
            },
            {
              label: localize('com_ui_delete'),
              onClick: () => setDeleteOpen(true),
              icon: <Trash className="icon-sm text-text-primary me-2" aria-hidden="true" />,
              ariaHasPopup: 'dialog' as const,
              hideOnClick: false,
              ref: deleteButtonRef,
              render: (props) => <button {...props} />,
            },
          ]
        : []),
    ],
    [localize, runNow, running, canInspectConsent, canWrite, onEdit, schedule],
  );

  const lastRunConvoId = schedule.lastRun?.conversationId;

  /** The agent, the cadence and the project are the row's detail, on one line in the
   *  order you would say them. The full text stays in `title`, since the line is the
   *  first thing a narrow panel truncates. */
  const detailText = [agentName, cadenceText, projectName].filter(Boolean).join(' · ');

  const rowActions = (canWrite || canInspectConsent) && (
    /* Not a collapsible slot: this panel's rows end at the sidebar's resize handle, and a
       slot collapsed to zero width puts the switch's clickable point under that handle. */
    <div className="flex shrink-0 items-center gap-2">
      {canWrite && (
        <Switch
          checked={schedule.enabled}
          onCheckedChange={toggle}
          disabled={toggling}
          aria-label={`${localize('com_ui_schedule_enabled')}: ${schedule.name}`}
          className="shrink-0"
        />
      )}
      <DropdownPopup
        portal={true}
        menuId={menuId}
        focusLoop={true}
        className="z-[125]"
        unmountOnHide={true}
        isOpen={menuOpen}
        setIsOpen={setMenuOpen}
        trigger={
          <Ariakit.MenuButton
            id={`schedule-menu-${schedule.id}`}
            aria-label={`${localize('com_ui_schedule_options')}: ${schedule.name}`}
            className={rowActionClasses({ open: menuOpen })}
          >
            <Ellipsis className="size-4" aria-hidden={true} />
          </Ariakit.MenuButton>
        }
        items={dropdownItems}
      />
    </div>
  );

  return (
    <div
      data-testid="schedule-card"
      className="group hover:bg-surface-active-alt rounded-lg bg-transparent px-3 py-2.5"
    >
      <div className="flex items-start gap-2.5">
        {/* The state, in the margin: a filled dot for a schedule that is running to its
            cadence, a hollow one for a paused one, and a triangle for the two states that
            want the owner rather than the clock. */}
        <StateMarker tone={rowState.tone} />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className="text-text-primary min-w-0 flex-1 truncate text-sm font-medium">
              {schedule.name}
            </span>
            <TrailingState
              label={rowState.label}
              tone={rowState.tone}
              nextRun={nextRun}
              conversationId={rowState.tone === 'running' ? undefined : lastRunConvoId}
              onOpenRun={() => navigate(`/c/${lastRunConvoId}`)}
              openRunLabel={localize('com_ui_schedule_last_run')}
            />
          </div>
          <div className="mt-0.5 flex items-center gap-2">
            <p className="text-text-secondary min-w-0 flex-1 truncate text-xs" title={detailText}>
              {detailText}
            </p>
            {rowState.tone === 'running' && lastRunConvoId && (
              <Link
                to={`/c/${lastRunConvoId}`}
                aria-label={`${localize('com_ui_schedule_last_run')}: ${schedule.name}`}
                className="text-text-secondary focus-visible:ring-text-primary shrink-0 rounded-sm text-xs hover:underline focus-visible:ring-2 focus-visible:outline-hidden"
              >
                {localize('com_ui_schedule_last_run')}
              </Link>
            )}
            {rowActions}
          </div>
          {pipeline && (
            <Pipeline
              name={schedule.name}
              steps={scheduleSteps(schedule, cadenceText, projectName, consentEnabled === true)}
              source={
                <span className="inline-flex items-center gap-1">
                  <Clock className="size-3 shrink-0" aria-hidden="true" />
                  {localize('com_ui_automations_trigger_schedule')}
                </span>
              }
              onStep={
                canWrite || canInspectConsent
                  ? (step, chip) => {
                      chipRef.current = chip;
                      if (step === 'tools' && canInspectConsent) setConsentOpen(true);
                      else if (canWrite && onEdit) onEdit(schedule);
                      else if (canWrite) setEditOpen(true);
                    }
                  : undefined
              }
            />
          )}
          {/* Only what the two lines above cannot say: why the clock stopped, and how to get
              an MCP server back. A healthy schedule shows neither. */}
          {disabledLabel != null && (
            <div className="mt-1.5">
              <Chip tone="error">{localize(disabledLabel)}</Chip>
            </div>
          )}
          <ScheduleMCPRecovery
            outcomes={outcomes}
            fallbackAgentId={schedule.agent_id}
            agentNames={agentNames}
            onOpenAgent={(ownerId) => navigate(`/c/new?agent_id=${encodeURIComponent(ownerId)}`)}
          />
        </div>
      </div>
      {consentOpen && (
        <Consent
          canConfirm={canWrite}
          id={schedule.id}
          name={schedule.name}
          onOpenChange={setConsentOpen}
          triggerRef={chipRef.current != null ? chipRef : consentButtonRef}
        />
      )}
      {editOpen && (
        <ScheduleDialog
          open={editOpen}
          onOpenChange={setEditOpen}
          schedule={schedule}
          triggerRef={
            chipRef.current != null
              ? chipRef
              : (editButtonRef as React.MutableRefObject<HTMLButtonElement | null>)
          }
        />
      )}
      <DeleteSchedule
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        triggerRef={deleteButtonRef as React.MutableRefObject<HTMLButtonElement | null>}
        scheduleId={schedule.id}
        scheduleName={schedule.name}
      />
    </div>
  );
}
