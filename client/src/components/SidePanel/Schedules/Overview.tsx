import { useAtomValue } from 'jotai';
import { useNavigate } from 'react-router-dom';
import { Alert, Button, Chip, Switch } from '@librechat/client';
import type { TSchedule } from 'librechat-data-provider';
import type { ScheduleRowState } from './state';
import { RowHead, Rows, Section } from '~/components/Workspace/Page/Section';
import { passedReason, resultWords } from '~/components/Automations/results';
import { CHAT_RUNS } from '~/components/SidePanel/Agents/Events/labels';
import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import { activityHref } from '~/components/Workspace/paths';
import ScheduleMCPRecovery from './ScheduleMCPRecovery';
import useScheduleActions from './actions';
import { useLocalize } from '~/hooks';

/** Where a stored schedule stands: whether it runs, when it runs next and how the last run
 *  ended. These act at once, apart from the form, since switching a schedule off should not
 *  wait for a Save. */
export default function Overview({
  schedule,
  canWrite,
  saving = false,
  nextRun,
  rowState,
  agentNames,
  actions,
}: {
  schedule: TSchedule;
  canWrite: boolean;
  saving?: boolean;
  nextRun: { relative: string } | null;
  rowState: ScheduleRowState;
  agentNames: Record<string, string>;
  actions: ReturnType<typeof useScheduleActions>;
}) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const guard = useAtomValue(leaveGuardAtom);
  /* The form beside this may hold unsaved edits: leaving the page asks first. */
  const leave = (to: string) => {
    const go = () => navigate(to);
    if (guard) guard(go);
    else go();
  };
  const { outcomes, disabledLabel, toggle, toggling, toggleError } = actions;
  const conversationId = schedule.lastRun?.conversationId;
  const opens = schedule.lastRun != null && CHAT_RUNS.has(schedule.lastRun.status);
  /** Why the last run did not take place, while that run is what the row speaks of. */
  const why =
    schedule.lastRun != null && (rowState.result === true || rowState.label == null)
      ? passedReason(schedule.lastRun)
      : undefined;
  const lastResult = rowState.label ?? (why != null ? localize(resultWords.skipped) : null);
  return (
    <Section title={localize('com_ui_schedule_state')}>
      {toggleError != null && (
        <div className="mb-3">
          <Alert variant="error">{toggleError}</Alert>
        </div>
      )}
      <Rows>
        <RowHead id="schedule-enabled-label" label={localize('com_ui_schedule_enabled')}>
          <Switch
            checked={schedule.enabled}
            onCheckedChange={(checked) => {
              if (toggling || saving) {
                return;
              }
              toggle(checked);
            }}
            disabled={!canWrite || toggling || saving}
            aria-busy={toggling}
            aria-labelledby="schedule-enabled-label"
          />
        </RowHead>
        {nextRun != null && (
          <RowHead label={localize('com_ui_schedule_next_runs')}>
            <span className="text-text-secondary text-sm">{nextRun.relative}</span>
          </RowHead>
        )}
        {schedule.lastRun != null && (
          <RowHead label={localize('com_ui_schedule_last_run')}>
            {lastResult != null && rowState.tone !== 'paused' && (
              <Chip tone={rowState.tone === 'error' ? 'error' : 'warning'}>{lastResult}</Chip>
            )}
            {opens && conversationId != null && conversationId !== '' && (
              <Button asChild variant="outline" size="xs">
                <GuardedLink to={`/c/${conversationId}`}>{localize('com_ui_open')}</GuardedLink>
              </Button>
            )}
          </RowHead>
        )}
        {why != null && <p className="text-text-secondary -mt-2 pb-2 text-sm">{localize(why)}</p>}
        <RowHead label={localize('com_ui_automations_recent_runs')}>
          <Button asChild variant="ghost" size="xs">
            <GuardedLink
              to={activityHref(`automation=schedule:${encodeURIComponent(schedule.id)}`)}
            >
              {localize('com_ui_automations_view_all')}
            </GuardedLink>
          </Button>
        </RowHead>
      </Rows>
      {disabledLabel != null && (
        <div className="mt-2">
          <Chip tone="error" wrap={true}>
            {localize(disabledLabel)}
          </Chip>
        </div>
      )}
      <div className="mt-2">
        <ScheduleMCPRecovery
          outcomes={outcomes}
          fallbackAgentId={schedule.agent_id}
          agentNames={agentNames}
          onOpenAgent={(ownerId) => leave(`/c/new?agent_id=${encodeURIComponent(ownerId)}`)}
        />
      </div>
    </Section>
  );
}
