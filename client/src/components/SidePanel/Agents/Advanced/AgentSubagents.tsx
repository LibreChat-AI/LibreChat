import React, { useCallback, useMemo } from 'react';
import { Network, Users } from 'lucide-react';
import { EmptyState, Switch } from '@librechat/client';
import { isSubagentGraphsEnabled } from 'librechat-data-provider';
import type { ControllerRenderProps } from 'react-hook-form';
import type { AgentForm } from '~/common';
import {
  ListMeta,
  getRuntime,
  AddAgentSelect,
  StaticAgentRow,
  useSelectableAgents,
} from './AgentList';
import { setSubagentsEnabled } from '../Tools/items/orchestration';
import OrchestrationPattern from './OrchestrationPattern';
import { useLocalize } from '~/hooks';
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

  const { options, getAgent } = useSelectableAgents({
    currentAgentId,
    exclude: agentIds,
    a2a: true,
  });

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

  const removeAgentAt = (index: number) => {
    setAgentIds(agentIds.filter((_, i) => i !== index));
  };

  const selfId = 'subagents-self-toggle';
  const nothingToSpawn = enabled && !allowSelf && agentIds.length === 0 && graphCount === 0;

  return (
    <OrchestrationPattern
      icon={<Network className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />}
      title={localize('com_ui_agent_subagents')}
      subtitle={localize('com_ui_agent_subagents_subtitle')}
      beta
      info={
        <>
          <p className="text-text-secondary text-sm">{localize('com_ui_agent_subagents_info')}</p>
          <p className="text-text-secondary text-sm">{localize('com_ui_agent_subagents_info_2')}</p>
        </>
      }
      trailing={
        <Switch
          checked={enabled}
          onCheckedChange={setEnabled}
          aria-label={localize('com_ui_agent_subagents_enable')}
        />
      }
    >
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

          <div className="flex flex-col gap-0.5">
            <ListMeta
              label={localize('com_ui_agent_subagents_agents')}
              count={agentIds.length}
              max={maxSubagents}
            />

            {agentIds.map((agentId, idx) => {
              const details = getAgent(agentId);
              return (
                <StaticAgentRow
                  key={agentId}
                  agent={details}
                  name={details?.name ?? agentId}
                  note={
                    getRuntime(details) === 'a2a'
                      ? localize('com_ui_agent_subagents_remote')
                      : undefined
                  }
                  onRemove={() => removeAgentAt(idx)}
                  removeLabel={localize('com_ui_agent_subagents_remove', {
                    0: details?.name ?? agentId,
                  })}
                />
              );
            })}

            {agentIds.length < maxSubagents && (
              <AddAgentSelect
                options={options}
                onSelect={addAgent}
                placeholder={localize('com_ui_agent_subagents_add')}
                ariaLabel={localize('com_ui_agent_subagents_add')}
              />
            )}

            {agentIds.length >= maxSubagents && (
              <p className="text-text-tertiary pt-1 text-center text-xs italic">
                {localize('com_ui_agent_subagents_max', { 0: maxSubagents })}
              </p>
            )}
          </div>

          {nothingToSpawn && (
            <EmptyState icon={Users} title={localize('com_ui_agent_subagents_empty')} />
          )}
        </>
      )}
    </OrchestrationPattern>
  );
};

export default AgentSubagents;
