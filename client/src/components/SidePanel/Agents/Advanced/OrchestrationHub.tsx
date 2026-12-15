import { Controller, useFormContext } from 'react-hook-form';
import { AgentCapabilities, MAX_SUBAGENTS } from 'librechat-data-provider';
import type { AgentForm } from '~/common';
import { useAgentPanelContext } from '~/Providers';
import AgentSubagents from './AgentSubagents';
import AgentHandoffs from './AgentHandoffs';
import Graphs from './Graphs';

interface OrchestrationHubProps {
  currentAgentId: string;
  tool: 'subagents' | 'subagent_graphs' | 'handoffs';
}

/** Settings for one native collaboration tool, never the other tool's fields. */
export default function OrchestrationHub({ currentAgentId, tool }: OrchestrationHubProps) {
  const { control } = useFormContext<AgentForm>();
  const { agentsConfig } = useAgentPanelContext();

  if (tool === 'subagent_graphs') {
    return agentsConfig?.capabilities.includes(AgentCapabilities.subagent_graphs) ? (
      <Graphs currentAgentId={currentAgentId} />
    ) : null;
  }

  if (tool === 'subagents') {
    if (!agentsConfig?.capabilities.includes(AgentCapabilities.subagents)) {
      return null;
    }
    /** Graph teams are subagents too, so their list follows in the same dialog. */
    return (
      <div className="flex flex-col gap-6">
        <Controller
          name="subagents"
          control={control}
          render={({ field }) => (
            <AgentSubagents
              field={field}
              currentAgentId={currentAgentId}
              maxSubagents={agentsConfig.maxSubagents ?? MAX_SUBAGENTS}
              capabilities={agentsConfig.capabilities}
              fileSharingEnabled={agentsConfig.fileSharing?.enabled === true}
            />
          )}
        />
        {agentsConfig.capabilities.includes(AgentCapabilities.subagent_graphs) && (
          <Graphs currentAgentId={currentAgentId} embedded />
        )}
      </div>
    );
  }

  return (
    <Controller
      name="edges"
      control={control}
      defaultValue={[]}
      render={({ field }) => <AgentHandoffs field={field} currentAgentId={currentAgentId} />}
    />
  );
}
