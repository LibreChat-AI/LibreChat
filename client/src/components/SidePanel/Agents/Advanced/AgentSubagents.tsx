import React, { useCallback, useMemo, useState } from 'react';
import { Users } from 'lucide-react';
import { isSubagentGraphsEnabled } from 'librechat-data-provider';
import { Button, Checkbox, Label, Switch } from '@librechat/client';
import type { ControllerRenderProps } from 'react-hook-form';
import type { AgentForm } from '~/common';
import { setSubagentsEnabled } from '../Tools/items/orchestration';
import { AddAgentSelect, useSelectableAgents } from './AgentList';
import { FooterAction } from '../Tools/ItemDialog/slot';
import { Field } from '../Builder/Row';
import { useLocalize } from '~/hooks';
import Group from '../Builder/Group';
import { ToggleSetting } from './ui';

interface AgentSubagentsProps {
  field: ControllerRenderProps<AgentForm, 'subagents'>;
  currentAgentId: string;
  maxSubagents: number;
  fileSharingEnabled?: boolean;
  capabilities?: readonly string[];
}

const AgentSubagents: React.FC<AgentSubagentsProps> = ({
  field,
  currentAgentId,
  maxSubagents,
  fileSharingEnabled = false,
  capabilities,
}) => {
  const localize = useLocalize();

  const fieldValue = field.value;
  const value = useMemo(() => fieldValue ?? {}, [fieldValue]);
  const enabled = value.enabled === true;
  const allowSelf = value.allowSelf !== false;
  const agentIds = useMemo(() => value.agent_ids ?? [], [value.agent_ids]);
  const graphCount = isSubagentGraphsEnabled(value, capabilities) ? (value.graphs?.length ?? 0) : 0;

  const { options, getAgent } = useSelectableAgents({ currentAgentId, exclude: agentIds });

  const setEnabled = useCallback(
    (next: boolean) => {
      /**
       * Persist `{ enabled: false }` (with the existing selections preserved)
       * rather than `undefined`. The backend's `removeNullishValues` strips
       * undefined fields from PATCH payloads, so setting the whole object to
       * undefined would leave the server copy enabled. An explicit
       * `enabled: false` flows through as a real update.
       */
      field.onChange(setSubagentsEnabled(value, next, capabilities));
    },
    [field, value, capabilities],
  );

  const setAllowSelf = useCallback(
    (next: boolean) => {
      field.onChange({ ...value, enabled: true, allowSelf: next });
    },
    [field, value],
  );

  const setShareFiles = useCallback(
    (next: boolean) => {
      field.onChange({ ...value, shareFiles: next });
    },
    [field, value],
  );

  const setAgentIds = useCallback(
    (ids: string[]) => {
      field.onChange({
        ...value,
        enabled: true,
        allowSelf: value.allowSelf ?? true,
        agent_ids: ids,
      });
    },
    [field, value],
  );

  const addAgent = useCallback(
    (agentId: string) => {
      if (!agentId || agentIds.length >= maxSubagents || agentIds.includes(agentId)) {
        return;
      }

      /** Commit the selection directly to react-hook-form. Deferring this
       * through component state and an effect allowed an immediate form submit
       * to persist the enable toggles before the selected roster. */
      setAgentIds([...agentIds, agentId]);
    },
    [agentIds, maxSubagents, setAgentIds],
  );

  const [marked, setMarked] = useState<Set<string>>(new Set());
  const markedIds = agentIds.filter((id) => marked.has(id));
  const removeMarked = () => {
    setAgentIds(agentIds.filter((id) => !marked.has(id)));
    setMarked(new Set());
  };
  const setMarkedAt = (id: string, on: boolean) =>
    setMarked((prev) => {
      const next = new Set(prev);
      if (on) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });

  const selfId = 'subagents-self-toggle';
  const nothingToSpawn = enabled && !allowSelf && agentIds.length === 0 && graphCount === 0;

  return (
    <section aria-label={localize('com_ui_agent_subagents')} className="flex flex-col gap-3">
      <Field label={localize('com_ui_agent_subagents')} htmlFor="subagents-enabled-toggle">
        <Switch
          id="subagents-enabled-toggle"
          className="ms-auto"
          checked={enabled}
          onCheckedChange={setEnabled}
          aria-label={localize('com_ui_agent_subagents_enable')}
        />
      </Field>
      {enabled && (
        <>
          <ToggleSetting
            id={selfId}
            label={localize('com_ui_agent_subagents_allow_self')}
            checked={allowSelf}
            onCheckedChange={setAllowSelf}
            info={
              <p className="text-text-secondary text-sm">
                {localize('com_ui_agent_subagents_allow_self_info')}
              </p>
            }
          />

          {fileSharingEnabled && (
            <ToggleSetting
              id="subagents-share-files-toggle"
              label={localize('com_ui_agent_subagents_share_files')}
              checked={value.shareFiles === true}
              onCheckedChange={setShareFiles}
              info={
                <p className="text-text-secondary text-sm">
                  {localize('com_ui_agent_subagents_share_files_info')}
                </p>
              }
            />
          )}

          <Group
            title={localize('com_ui_agent_subagents_agents')}
            info={localize('com_ui_agent_subagents_info')}
          >
            {agentIds.length > 0 && (
              <ul className="flex flex-col">
                {agentIds.map((agentId) => {
                  const details = getAgent(agentId);
                  const name = details?.name ?? agentId;
                  const model = details != null && 'model' in details ? details.model : null;
                  const id = `subagent-${agentId}`;
                  return (
                    <li key={agentId} className="flex min-h-12 items-center gap-3">
                      <Checkbox
                        id={id}
                        checked={marked.has(agentId)}
                        onCheckedChange={(on) => setMarkedAt(agentId, on === true)}
                        aria-label={localize('com_ui_agent_subagents_remove', { 0: name })}
                      />
                      <Label
                        htmlFor={id}
                        variant="row"
                        className="flex min-w-0 flex-1 cursor-pointer flex-col"
                      >
                        <span className="text-text-primary truncate text-sm">{name}</span>
                        {model != null && model !== '' && (
                          <span className="text-text-secondary truncate text-xs">{model}</span>
                        )}
                      </Label>
                    </li>
                  );
                })}
              </ul>
            )}
            {agentIds.length < maxSubagents ? (
              <AddAgentSelect
                options={options}
                onSelect={addAgent}
                placeholder={localize('com_ui_agent_subagents_add')}
                ariaLabel={localize('com_ui_agent_subagents_add')}
              />
            ) : (
              <p className="text-text-tertiary text-center text-xs">
                {localize('com_ui_agent_subagents_max', { 0: maxSubagents })}
              </p>
            )}
          </Group>

          {nothingToSpawn && (
            <p className="text-text-warning flex items-center gap-2 text-xs">
              <Users size={14} aria-hidden="true" />
              {localize('com_ui_agent_subagents_empty')}
            </p>
          )}
        </>
      )}
      {enabled && markedIds.length > 0 && (
        <FooterAction>
          <Button type="button" variant="outline" onClick={removeMarked}>
            {localize('com_ui_agent_subagents_remove_marked', { count: markedIds.length })}
          </Button>
        </FooterAction>
      )}
    </section>
  );
};

export default AgentSubagents;
