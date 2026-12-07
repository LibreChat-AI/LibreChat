import { useId, useState } from 'react';
import { Controller } from 'react-hook-form';
import { Checkbox, Label } from '@librechat/client';
import type { ScheduleForm } from './form';
import { WorkspaceFields } from '~/components/SidePanel/Agents/Events/Workspaces';
import { useLocalize } from '~/hooks';
import Authorize from './Authorize';
import { FORM_ID } from './values';

/** What the schedule's runs may count on: whether every MCP server must be ready, and,
 *  where consent is on, what the agent may use while its owner is away. */
export default function Tools({ f }: { f: ScheduleForm }) {
  const localize = useLocalize();
  const title = useId();
  const [editingAgent, edit] = useState<string | null>(null);
  const {
    control,
    schedule,
    authorization,
    workspaces,
    values: { selectedAgentId },
  } = f;
  return (
    <section aria-labelledby={title} className="flex flex-col gap-4">
      <h2 id={title} className="text-sm font-medium">
        {localize('com_ui_events_grant_title')}
      </h2>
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
      {workspaces.visible && selectedAgentId !== '' && (
        <WorkspaceFields
          agentId={selectedAgentId}
          selections={workspaces.selections}
          editing={editingAgent === selectedAgentId}
          onEdit={(open) => edit(open ? selectedAgentId : null)}
          onChange={(selections) => {
            workspaces.change(selections);
            edit(null);
          }}
          readOnly={!workspaces.editable}
          saving={f.isLoading}
          note="com_ui_schedule_workspaces_note"
        />
      )}
      {authorization.enabled && selectedAgentId !== '' && (
        <Authorize
          key={workspaces.scope}
          scope={workspaces.scope}
          proposedRoots={workspaces.proposed}
          agentId={selectedAgentId}
          scheduleId={schedule && selectedAgentId === schedule.agent_id ? schedule.id : undefined}
          onChange={authorization.onChange}
        />
      )}
      {authorization.enabled && workspaces.changed && selectedAgentId !== '' && (
        <div className="flex items-center gap-2">
          <Checkbox
            id={`${FORM_ID}-workspace-confirm`}
            aria-labelledby={`${FORM_ID}-workspace-confirm-label`}
            checked={workspaces.confirmed}
            onCheckedChange={(checked) => workspaces.confirm(checked === true)}
          />
          <Label
            id={`${FORM_ID}-workspace-confirm-label`}
            htmlFor={`${FORM_ID}-workspace-confirm`}
            className="text-sm"
          >
            {localize('com_ui_schedule_workspaces_confirm')}
          </Label>
        </div>
      )}
    </section>
  );
}
