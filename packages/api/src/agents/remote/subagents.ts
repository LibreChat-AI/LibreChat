import { AgentCapabilities } from 'librechat-data-provider';
import type { Agent } from 'librechat-data-provider';
import type { OpenAIRunContextDeps, OpenAIRunContextParams, RemotePromptAgent } from './prompt';
import type { ModelBoundContentInput } from '~/middleware/modelBoundContent';
import type { CreateLazyAgentHistoryResolverParams } from '../lazyHistory';
import type { AgentContentInput } from '~/protection/adapters/submissions';
import type { DiscoverConnectedAgentsDeps } from '../discovery';
import type { AgentExecutionContext } from '../runtime';
import type { InitializedAgent } from '../initialize';
import type { ServerRequest } from '~/types';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { collectModelBoundAgentFiles } from '../hitl/inspection';
import { createLazyAgentHistoryResolver } from '../lazyHistory';
import { reportLocatorTraversalFailure } from '~/app/metrics';
import { applyRemoteAgentContext } from './prompt';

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
    runtime,
    skillAccess,
    getRunContext,
    getClientToolNames,
  }: {
    req?: ServerRequest;
    runtime?: AgentExecutionContext;
    skillAccess: RemoteSkillAccess;
    getRunContext: () => Omit<OpenAIRunContextParams, 'runAgents' | 'req'>;
    getClientToolNames?: () => ReadonlySet<string>;
  },
  contextDeps?: OpenAIRunContextDeps,
): Required<
  Pick<
    DiscoverConnectedAgentsDeps,
    'getLazyHistory' | 'checkDescriptorContent' | 'prepareSelectedAgent'
  >
> {
  const appConfig = runtime?.appConfig ?? req?.config;
  const user = runtime?.user ?? req?.user;
  const capabilities = new Set(appConfig?.endpoints?.agents?.capabilities);
  const history = createLazyAgentHistoryResolver({
    ...skillAccess,
    userId: user?.id,
    userRole: user?.role,
    maxCatalogSkills: appConfig?.endpoints?.agents?.skills?.maxCatalogSkills,
    configuredMcpServerNames: Object.keys(appConfig?.mcpConfig ?? {}),
    deferredToolsAvailable: capabilities.has(AgentCapabilities.deferred_tools),
    programmaticToolsAvailable: capabilities.has(AgentCapabilities.programmatic_tools),
    backgroundToolsAvailable: capabilities.has(AgentCapabilities.run_in_background),
  });
  const inspection = {
    onTraversalFailure: reportLocatorTraversalFailure,
    filters: appConfig?.filters,
    legacyPii: appConfig?.messageFilter?.pii as ModelBoundContentInput['legacyPii'],
  };
  return {
    getLazyHistory: history.resolve,
    checkDescriptorContent: (descriptor: Pick<Agent, 'name' | 'description'>) =>
      assertModelBoundContent({ ...inspection, agents: [descriptor] }),
    prepareSelectedAgent: async (config: InitializedAgent) => {
      const clientToolNames = getClientToolNames?.();
      if (
        clientToolNames?.size &&
        config.toolDefinitions?.some(({ name }) => clientToolNames.has(name))
      ) {
        throw new Error('A selected subagent provides a function tool declared by the caller.');
      }
      await applyRemoteAgentContext(
        {
          ...getRunContext(),
          ...(runtime ? { runtime } : { req }),
          runAgents: [config as unknown as RemotePromptAgent],
        },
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
