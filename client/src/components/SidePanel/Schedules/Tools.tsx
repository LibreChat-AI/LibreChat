import { useId, useState } from 'react';
import { Controller } from 'react-hook-form';
import { Checkbox, InfoHoverCard, Label, Radio } from '@librechat/client';
import type { ScheduleForm } from './form';
import { WorkspaceFields } from '~/components/SidePanel/Agents/Events/Workspaces';
import { useLocalize } from '~/hooks';
import Authorize from './Authorize';
import { FORM_ID } from './values';

/** What the schedule's runs may count on: what happens without an MCP server, and,
 *  where consent is on, what the agent may use while its owner is away. */
export default function Tools({ f }: { f: ScheduleForm }) {
  const localize = useLocalize();
  const title = useId();
  return (
    <section aria-labelledby={title} className="flex flex-col gap-4">
      <h2 id={title} className="text-sm font-medium">
        {localize('com_ui_events_grant_title')}
      </h2>
      <ToolFields f={f} />
    </section>
  );
}

/**
 * The controls behind {@link Tools}, for an editor that lays out its own section: the strict
 * MCP switch, the workspace roots, the tool choice, and the confirmation a change of roots
 * needs before the form can save. `formId` keeps the control ids unique per form.
 */
export function ToolFields({
  f,
  formId = FORM_ID,
  agentField = false,
}: {
  f: ScheduleForm;
  formId?: string;
  agentField?: boolean;
}) {
  const localize = useLocalize();
  const [editingAgent, edit] = useState<string | null>(null);
  const help = (
    <InfoHoverCard
      icon="info"
      className={agentField ? 'float-end ms-1' : undefined}
      text={localize('com_ui_schedule_mcp_strict_note')}
    />
  );
  const {
    control,
    schedule,
    authorization,
    workspaces,
    values: { selectedAgentId },
  } = f;
  return (
    <>
      <Controller
        name="mcpStrict"
        control={control}
        render={({ field }) => (
          <div
            data-agent-field={agentField ? 'availability' : undefined}
            className="flex flex-col gap-1.5"
          >
            <div className={agentField ? 'w-fit' : 'flex items-center gap-1'}>
              {agentField && help}
              <span id={`${formId}-mcp-strict-label`} className="text-sm font-medium">
                {localize('com_ui_schedule_mcp_strict')}
              </span>
              {!agentField && help}
            </div>
            <Radio
              fullWidth={true}
              wrap={true}
              aria-labelledby={`${formId}-mcp-strict-label`}
              options={[
                { value: 'run', label: localize('com_ui_schedule_mcp_strict_run') },
                { value: 'skip', label: localize('com_ui_schedule_mcp_strict_skip') },
              ]}
              value={field.value ? 'skip' : 'run'}
              onChange={(value) => field.onChange(value === 'skip')}
            />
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
          creating={schedule == null}
          onChange={authorization.onChange}
        />
      )}
      {authorization.enabled && workspaces.changed && selectedAgentId !== '' && (
        <div className="flex items-center gap-2">
          <Checkbox
            id={`${formId}-workspace-confirm`}
            aria-labelledby={`${formId}-workspace-confirm-label`}
            checked={workspaces.confirmed}
            onCheckedChange={(checked) => workspaces.confirm(checked === true)}
          />
          <Label
            id={`${formId}-workspace-confirm-label`}
            htmlFor={`${formId}-workspace-confirm`}
            className="text-sm"
          >
            {localize('com_ui_schedule_workspaces_confirm')}
          </Label>
        </div>
      )}
    </>
  );
}
