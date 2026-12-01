import { useAtomValue } from 'jotai';
import { Link, useNavigate } from 'react-router-dom';
import { Button, Chip, Switch } from '@librechat/client';
import type { TSchedule } from 'librechat-data-provider';
import type { ScheduleRowState } from './state';
import { RowHead, Rows, Section } from '~/components/Workspace/Page/Section';
import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import ScheduleMCPRecovery from './ScheduleMCPRecovery';
import useScheduleActions from './actions';
import { useLocalize } from '~/hooks';

/** Where a stored schedule stands: whether it runs, when it runs next and how the last run
 *  ended. These act at once, apart from the form, since switching a schedule off should not
 *  wait for a Save. */
export default function Overview({
  schedule,
  canWrite,
  nextRun,
  rowState,
  agentNames,
  actions,
}: {
  schedule: TSchedule;
  canWrite: boolean;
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
    if (guard) {
      guard(go);
    } else {
      go();
    }
  };
  const { outcomes, disabledLabel, toggle, toggling } = actions;
  const conversationId = schedule.lastRun?.conversationId;
  return (
    <Section title={localize('com_ui_schedule_state')}>
      <Rows>
        <RowHead id="schedule-enabled-label" label={localize('com_ui_schedule_enabled')}>
          <Switch
            checked={schedule.enabled}
            onCheckedChange={toggle}
            disabled={!canWrite || toggling}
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
            {rowState.label != null && rowState.tone !== 'paused' && (
              <Chip tone={rowState.tone === 'error' ? 'error' : 'warning'}>{rowState.label}</Chip>
            )}
            {conversationId != null && conversationId !== '' && (
              <Button asChild variant="outline" size="xs">
                <Link
                  to={`/c/${conversationId}`}
                  onClick={(event) => {
                    /* A modified click opens a new tab and leaves this page as it is. */
                    if (
                      !guard ||
                      event.button !== 0 ||
                      event.ctrlKey ||
                      event.metaKey ||
                      event.shiftKey
                    ) {
                      return;
                    }
                    event.preventDefault();
                    leave(`/c/${conversationId}`);
                  }}
                >
                  {localize('com_ui_open')}
                </Link>
              </Button>
            )}
          </RowHead>
        )}
      </Rows>
      {disabledLabel != null && (
        <div className="mt-2">
          <Chip tone="error">{localize(disabledLabel)}</Chip>
        </div>
      )}
      <div className="mt-2">
        <ScheduleMCPRecovery
          outcomes={outcomes}
          fallbackAgentId={schedule.agent_id}
          agentNames={agentNames}
          onOpenAgent={(ownerId) => leave(`/workspace/agents?agent=${encodeURIComponent(ownerId)}`)}
        />
      </div>
    </Section>
  );
}
