import { Controller } from 'react-hook-form';
import { Checkbox, Label } from '@librechat/client';
import type { ScheduleForm } from './form';
import { useLocalize } from '~/hooks';
import Authorize from './Authorize';
import { FORM_ID } from './values';

/** What the schedule's runs may count on: whether every MCP server must be ready, and,
 *  where consent is on, what the agent may use while its owner is away. */
export default function Tools({ f }: { f: ScheduleForm }) {
  const localize = useLocalize();
  const {
    control,
    schedule,
    authorization,
    values: { selectedAgentId },
  } = f;
  return (
    <div className="flex flex-col gap-4">
      <Controller
        name="mcpStrict"
        control={control}
        render={({ field }) => (
          <div className="flex items-start gap-2">
            <Checkbox
              id={`${FORM_ID}-mcp-strict`}
              checked={field.value}
              aria-labelledby={`${FORM_ID}-mcp-strict-label`}
              aria-describedby={`${FORM_ID}-mcp-strict-note`}
              onCheckedChange={(checked) => field.onChange(checked === true)}
            />
            <div className="space-y-1">
              <Label
                id={`${FORM_ID}-mcp-strict-label`}
                htmlFor={`${FORM_ID}-mcp-strict`}
                className="text-sm font-medium"
              >
                {localize('com_ui_schedule_mcp_strict')}
              </Label>
              <p id={`${FORM_ID}-mcp-strict-note`} className="text-text-secondary text-xs">
                {localize('com_ui_schedule_mcp_strict_note')}
              </p>
            </div>
          </div>
        )}
      />
      {authorization.enabled && selectedAgentId !== '' && (
        <Authorize
          key={selectedAgentId}
          agentId={selectedAgentId}
          scheduleId={schedule && selectedAgentId === schedule.agent_id ? schedule.id : undefined}
          onChange={authorization.onChange}
        />
      )}
    </div>
  );
}
