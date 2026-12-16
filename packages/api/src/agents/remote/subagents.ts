import { AgentCapabilities } from 'librechat-data-provider';
import type { Agent, ScheduleMCPOutcome } from 'librechat-data-provider';
import type { OpenAIRunContextDeps, OpenAIRunContextParams, RemotePromptAgent } from './prompt';
import type { ModelBoundContentInput } from '~/middleware/modelBoundContent';
import type { CreateLazyAgentHistoryResolverParams } from '../lazyHistory';
import type { AgentContentInput } from '~/protection/adapters/submissions';
import type { DiscoverConnectedAgentsDeps } from '../discovery';
import type { InitializedAgent } from '../initialize';
import type { ServerRequest } from '~/types';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { collectModelBoundAgentFiles } from '../hitl/inspection';
import { createLazyAgentHistoryResolver } from '../lazyHistory';
import { reportLocatorTraversalFailure } from '~/app/metrics';
import { applyRemoteAgentContext } from './prompt';
import { checkMCPLoad } from './mcp';

type RemoteSkillAccess = Pick<
  CreateLazyAgentHistoryResolverParams,
  | 'accessibleSkillIds'
  | 'editableSkillIds'
  | 'ephemeralSkillsToggle'
  | 'skillsCapabilityEnabled'
  | 'skillStates'
  | 'defaultActiveOnShare'
  | 'listSkillsByAccess'
  | 'listAlwaysApplySkills'
  | 'getAccessibleMcpServerNames'
  | 'canAuthorSkillFiles'
>;

/** Both remote protocols advertise the same capability metadata and admit the selected child's context. */
export function createRemoteSubagentHooks(
  {
    req,
    skillAccess,
    getRunContext,
    getClientToolNames,
    onMCPLoad,
  }: {
    req: ServerRequest;
    skillAccess: RemoteSkillAccess;
    getRunContext: () => Omit<OpenAIRunContextParams, 'runAgents' | 'req'>;
    getClientToolNames?: () => ReadonlySet<string>;
    /** Told which MCP servers the run goes without once a selected child's tools have loaded. */
    onMCPLoad?: (outcomes: ScheduleMCPOutcome[] | undefined) => void;
  },
  contextDeps?: OpenAIRunContextDeps,
): Required<
  Pick<
    DiscoverConnectedAgentsDeps,
    'getLazyHistory' | 'checkDescriptorContent' | 'prepareSelectedAgent'
  >
> {
  const capabilities = new Set(req.config?.endpoints?.agents?.capabilities);
  const history = createLazyAgentHistoryResolver({
    ...skillAccess,
    userId: req.user?.id,
    userRole: req.user?.role,
    maxCatalogSkills: req.config?.endpoints?.agents?.skills?.maxCatalogSkills,
    configuredMcpServerNames: Object.keys(req.config?.mcpConfig ?? {}),
    deferredToolsAvailable: capabilities.has(AgentCapabilities.deferred_tools),
    programmaticToolsAvailable: capabilities.has(AgentCapabilities.programmatic_tools),
    backgroundToolsAvailable: capabilities.has(AgentCapabilities.run_in_background),
  });
  const inspection = {
    onTraversalFailure: reportLocatorTraversalFailure,
    filters: req.config?.filters,
    legacyPii: req.config?.messageFilter?.pii as ModelBoundContentInput['legacyPii'],
  };
  return {
    getLazyHistory: history.resolve,
    checkDescriptorContent: (descriptor: Pick<Agent, 'name' | 'description'>) =>
      assertModelBoundContent({ ...inspection, agents: [descriptor] }),
    prepareSelectedAgent: async (config: InitializedAgent) => {
      // A child loaded once the run started is held to the same MCP readiness before it runs.
      const outcomes = checkMCPLoad(req);
      onMCPLoad?.(outcomes);
      const clientToolNames = getClientToolNames?.();
      if (
        clientToolNames?.size &&
        config.toolDefinitions?.some(({ name }) => clientToolNames.has(name))
      ) {
        throw new Error('A selected subagent provides a function tool declared by the caller.');
      }
      await applyRemoteAgentContext(
        { ...getRunContext(), req, runAgents: [config as unknown as RemotePromptAgent] },
        contextDeps,
      );
      assertModelBoundContent({
        ...inspection,
        agents: [config as unknown as AgentContentInput],
        skills: [...(config.manualSkillPrimes ?? []), ...(config.alwaysApplySkillPrimes ?? [])],
        files: collectModelBoundAgentFiles([config]),
      });
    },
  };
}
