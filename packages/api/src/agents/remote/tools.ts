import { logger } from '@librechat/data-schemas';
import { ResourceType } from 'librechat-data-provider';
import type { InitializeAgentParams } from '../initialize';
import { isContentFilterError } from '~/middleware/contentFilter';
import { isFatalAgentInitializationError } from '../errors';
import { getSafeErrorMetadata } from '~/utils/errors';

type ToolLoader = NonNullable<InitializeAgentParams['loadTools']>;
type ToolInput = Parameters<ToolLoader>[0];
type AgentFields = 'tools' | 'provider' | 'model' | 'tool_options' | 'repositoryInstructions';

interface RemoteToolRun {
  signal: AbortSignal;
  unattended: boolean;
  streamId?: string | null;
  jobCreatedAt?: number;
}

type RemoteToolRequest = Omit<ToolInput, AgentFields | 'agentId'> &
  RemoteToolRun & {
    agent: Pick<ToolInput, AgentFields> & { id: string };
    agentResourceType: ResourceType.REMOTE_AGENT;
    definitionsOnly: true;
  };

/** A host binds its tool service at ingress; initialization supplies the authorized agent inputs. */
export function createRemoteAgentToolLoader(
  run: RemoteToolRun,
  load: (request: RemoteToolRequest) => ReturnType<ToolLoader>,
): ToolLoader {
  return async ({
    agentId,
    tools,
    model,
    provider,
    tool_options,
    repositoryInstructions,
    prefetchRepositoryInstructions,
    requestBody,
    tool_resources,
    codeExecutionContext,
    attachedEnvironmentOptOut,
    accessibleMcpServerNames,
  }) => {
    try {
      return await load({
        agent: { id: agentId, tools, model, provider, tool_options, repositoryInstructions },
        prefetchRepositoryInstructions,
        requestBody,
        tool_resources,
        codeExecutionContext,
        attachedEnvironmentOptOut,
        accessibleMcpServerNames,
        agentResourceType: ResourceType.REMOTE_AGENT,
        definitionsOnly: true,
        signal: run.signal,
        unattended: run.unattended,
        streamId: run.streamId ?? null,
        jobCreatedAt: run.jobCreatedAt,
      });
    } catch (error) {
      if (
        isFatalAgentInitializationError(error, { signal: run.signal }) ||
        isContentFilterError(error)
      ) {
        throw error;
      }
      logger.error('Error loading tools for agent ' + agentId, getSafeErrorMetadata(error));
      return null;
    }
  };
}

type ToolGrantScope = Pick<import('./grants').RemoteAgentGrantServices, 'context' | 'narrowTools'>;
export interface RemoteAgentToolCatalog<
  Input extends { agent: { id: string }; toolNames: string[] },
  Result,
> {
  definitions: (
    input: RemoteToolRequest,
    context: ToolGrantScope['context'],
  ) => ReturnType<ToolLoader>;
  instances: (input: Input, context: ToolGrantScope['context']) => Promise<Result>;
}

export interface RemoteAgentToolServices<Input, Result> {
  loadToolDefinitions: (input: RemoteToolRequest) => ReturnType<ToolLoader>;
  loadToolsForExecution: (input: Input) => Promise<Result>;
}

/** Carry the run's grant into both tool discovery and deferred materialization. */
export function createRemoteAgentToolServices<
  Input extends { agent: { id: string }; toolNames: string[] },
  Result,
>(
  scope: ToolGrantScope,
  catalog: RemoteAgentToolCatalog<Input, Result>,
): RemoteAgentToolServices<Input, Result> {
  return {
    loadToolDefinitions: (input) =>
      catalog.definitions(
        {
          ...input,
          agent: { ...input.agent, tools: scope.narrowTools(input.agent.id, input.agent.tools) },
        },
        scope.context,
      ),
    loadToolsForExecution: (input) =>
      catalog.instances(
        {
          ...input,
          toolNames: scope.narrowTools(input.agent.id, input.toolNames),
        },
        scope.context,
      ),
  };
}
