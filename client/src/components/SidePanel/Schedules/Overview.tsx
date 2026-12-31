import { useAtomValue } from 'jotai';
import { useNavigate } from 'react-router-dom';
import { Alert, Button, Chip, Switch } from '@librechat/client';
import type { TSchedule } from 'librechat-data-provider';
import { CHAT_RUNS, runLabel } from '~/components/SidePanel/Agents/Events/labels';
import { RowHead, Rows, Section } from '~/components/Workspace/Page/Section';
import { classifyRun } from '~/components/Automations/activityRows';
import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import { passedReason } from '~/components/Automations/results';
import { activityHref } from '~/components/Workspace/paths';
import ScheduleMCPRecovery from './ScheduleMCPRecovery';
import ScheduleMCPWait from './ScheduleMCPWait';
import useScheduleActions from './actions';
import { describeRuns } from './cadence';
import { useLocalize } from '~/hooks';

/** Where a stored schedule stands: whether it runs, when it runs next and how the last run
 *  ended. These act at once, apart from the form, since switching a schedule off should not
 *  wait for a Save. */
export default function Overview({
  schedule,
  canWrite,
  saving = false,
  nextRun,
  agentNames,
  actions,
}: {
  schedule: TSchedule;
  canWrite: boolean;
  saving?: boolean;
  nextRun: { relative: string } | null;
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
  const { lastRun } = schedule;
  const conversationId = lastRun?.conversationId;
  const runs = describeRuns(schedule, localize);
  const why = lastRun != null ? passedReason(lastRun) : undefined;
  return (
    <Section title={localize('com_ui_schedule_state')}>
      {toggleError != null && (
        <div className="mb-3">
          <Alert variant="error">{toggleError}</Alert>
        </div>
      )}
      <Rows>
        <RowHead id="schedule-enabled-label" label={localize('com_ui_schedule_enabled')}>
          {schedule.finishedAt != null ? (
            <span className="text-text-secondary text-sm">
              {localize('com_ui_schedule_finished')}
            </span>
          ) : (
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
          )}
        </RowHead>
        {nextRun != null && (
          <RowHead label={localize('com_ui_schedule_next_runs')}>
            <span className="text-text-secondary text-sm">{nextRun.relative}</span>
          </RowHead>
        )}
        {runs != null && (
          <RowHead label={localize('com_ui_schedule_max_runs')}>
            <span className="text-text-secondary text-sm tabular-nums">{runs}</span>
          </RowHead>
        )}
        {lastRun != null && (
          <RowHead label={localize('com_ui_schedule_last_run')}>
            <Chip tone={classifyRun(lastRun).tone}>{localize(runLabel(lastRun))}</Chip>
            {CHAT_RUNS.has(lastRun.status) && conversationId != null && conversationId !== '' && (
              <Button asChild variant="outline" size="xs">
                <GuardedLink to={`/c/${conversationId}`}>{localize('com_ui_open')}</GuardedLink>
              </Button>
            )}
          </RowHead>
        )}
        {why != null && <p className="text-text-secondary -mt-2 pb-2 text-sm">{localize(why)}</p>}
        {schedule.origin != null && (
          <RowHead label={localize('com_ui_schedule_origin')}>
            <Button asChild variant="outline" size="xs">
              <GuardedLink to={`/c/${encodeURIComponent(schedule.origin.conversationId)}`}>
                {localize('com_ui_open')}
              </GuardedLink>
            </Button>
          </RowHead>
        )}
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
        {schedule.mcpWait != null ? (
          <ScheduleMCPWait
            wait={schedule.mcpWait}
            strict={schedule.mcpStrict === true}
            busy={actions.deciding}
            onDecide={canWrite ? actions.decide : undefined}
          />
        ) : (
          <ScheduleMCPRecovery
            passed={lastRun?.status === 'skipped_mcp'}
            outcomes={outcomes}
            at={lastRun?.firedAt}
            onRunAgain={
              !canWrite || saving || toggling || actions.running || guard != null
                ? undefined
                : () => actions.runNow()
            }
            fallbackAgentId={schedule.agent_id}
            agentNames={agentNames}
            onOpenAgent={(ownerId) => leave(`/c/new?agent_id=${encodeURIComponent(ownerId)}`)}
          />
        )}
      </div>
    </Section>
  );
}
