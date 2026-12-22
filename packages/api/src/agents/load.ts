import { logger } from '@librechat/data-schemas';
import {
  Constants,
  getModelKey,
  EModelEndpoint,
  BedrockProviders,
  isAgentsEndpoint,
  isEphemeralAgentId,
  getEphemeralSender,
  resolveSpecArtifacts,
  normalizeArtifactMode,
  encodeEphemeralAgentId,
  resolveMCPAppsPolicy,
  resolveSpecUserToggles,
  resolveSpecSkillsEnabled,
} from 'librechat-data-provider';
import type {
  AgentModelParameters,
  TEphemeralAgent,
  TModelSpec,
  Agent,
} from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { MCPClientCapabilityProfile } from '~/mcp/capabilities';
import type { PrimaryAgentRequest } from './authorized';
import type { ParsedServerConfig } from '~/mcp/types';
import {
  resolveEphemeralTools,
  resolveEphemeralMCPServers,
  publishEphemeralMCPServers,
  synthesizeToggleToolOptions,
} from '~/agents/toggles';
import { requiresEphemeralUserConnection, validateMCPServerConfig } from '~/mcp/utils';
import { resolveMCPClientCapabilityProfile } from '~/mcp/capabilities';
import { getLookupConcurrency } from '~/utils/concurrency';
import { takeAuthorizedPrimaryAgent } from './authorized';
import { getCustomEndpointConfig } from '~/app/config';
import { mapWithConcurrency } from '~/utils/promise';
import { orderNames } from '~/agents/promptCache';

const { mcp_all, mcp_delimiter } = Constants;
type ModelParametersWithInstructions = AgentModelParameters & {
  promptPrefix?: string | null;
  system?: string | null;
};

export function usesBedrockSystemField(
  endpoint: string,
  defaultParamsEndpoint?: string | null,
): boolean {
  return endpoint === EModelEndpoint.bedrock || defaultParamsEndpoint === EModelEndpoint.bedrock;
}

function prefersBedrockSystem(model?: string | null): boolean {
  if (typeof model !== 'string' || model === '') {
    return false;
  }
  const provider = getModelKey(EModelEndpoint.bedrock, model);
  return (
    provider === BedrockProviders.Anthropic ||
    provider === BedrockProviders.Moonshot ||
    provider === BedrockProviders.MoonshotAI
  );
}

/**
 * Resolves custom instructions for an ephemeral agent from `promptPrefix` and,
 * for Bedrock-backed endpoints, `system` (used by the Bedrock Anthropic and
 * Moonshot parameter panels). Prefers the active model's panel field whenever
 * it is present (including an explicit empty string so clearing instructions
 * does not reactivate a stale alternate field), falling back to the alternate
 * field only when the active field is absent.
 */
export function resolveEphemeralInstructions({
  endpoint,
  defaultParamsEndpoint,
  model,
  promptPrefix,
  system,
  fallback,
}: {
  endpoint: string;
  defaultParamsEndpoint?: string | null;
  model?: string | null;
  promptPrefix?: unknown;
  system?: unknown;
  fallback?: string;
}): string | undefined {
  const acceptsSystem = usesBedrockSystemField(endpoint, defaultParamsEndpoint);
  const parsedPrefix = typeof promptPrefix === 'string' ? promptPrefix : undefined;
  const parsedSystem = acceptsSystem && typeof system === 'string' ? system : undefined;

  if (acceptsSystem && prefersBedrockSystem(model)) {
    if (parsedSystem !== undefined) {
      return parsedSystem;
    }
    if (parsedPrefix !== undefined) {
      return parsedPrefix;
    }
  } else {
    if (parsedPrefix !== undefined) {
      return parsedPrefix;
    }
    if (parsedSystem !== undefined) {
      return parsedSystem;
    }
  }

  return fallback;
}

export interface LoadAgentDeps {
  /** Resolves the agent without its `versions` history; `version` carries the count. */
  getAgent: (searchParameter: {
    id: string;
  }) => Promise<(Agent & { version?: number; versions?: { length: number } }) | null>;
  getMCPServerTools: (
    userId: string,
    serverName: string,
    serverConfig?: ParsedServerConfig,
    capabilityProfile?: MCPClientCapabilityProfile,
  ) => Promise<Record<string, unknown> | null>;
  /** The MCP servers this user can reach, with the registry's tier precedence
   *  already applied — the resolution behind the client's catalog. Omitted, the
   *  chat selection is used as sent. */
  getAccessibleMCPServers?: (
    userId: string,
    role?: string,
  ) => Promise<Record<string, ParsedServerConfig>>;
}

export interface LoadAgentParams {
  req: PrimaryAgentRequest & {
    config?: AppConfig;
    body?: {
      promptPrefix?: string;
      system?: string;
      ephemeralAgent?: TEphemeralAgent;
    };
  };
  spec?: string;
  agent_id: string;
  endpoint: string;
  model_parameters?: AgentModelParameters & { model?: string };
}

/**
 * Load an ephemeral agent based on the request parameters.
 */
export async function loadEphemeralAgent(
  { req, spec, endpoint, model_parameters: _m }: Omit<LoadAgentParams, 'agent_id'>,
  deps: LoadAgentDeps,
): Promise<Agent | null> {
  const { model, ...model_parameters } = _m ?? ({} as unknown as AgentModelParameters);
  const modelSpecs = req.config?.modelSpecs as { list?: TModelSpec[] } | undefined;
  let modelSpec: TModelSpec | null = null;
  if (spec != null && spec !== '') {
    modelSpec = modelSpecs?.list?.find((s) => s.name === spec) ?? null;
  }
  const requestAgent: TEphemeralAgent | undefined = req.body?.ephemeralAgent;
  /** A spec that gives the user no control over its tools makes what it
   *  configures unconditional, so a request toggle against one is dropped. */
  const ephemeralAgent: TEphemeralAgent | undefined = resolveSpecUserToggles(
    requestAgent,
    modelSpec,
  );
  const userId = req.user?.id ?? '';
  const capabilityProfile = resolveMCPClientCapabilityProfile(
    resolveMCPAppsPolicy(req.config?.mcpSettings?.apps),
  );
  const mcpServers = new Set<string>(
    await resolveEphemeralMCPServers({
      selected: ephemeralAgent?.mcp,
      specServers: modelSpec?.mcpServers,
      userId,
      role: req.user?.role,
      getAccessibleMCPServers: deps.getAccessibleMCPServers,
    }),
  );
  /** Publish the servers this request will actually use back onto the body. The
   *  instruction path reads `req.body.ephemeralAgent.mcp` directly and prefers
   *  it over the agent's tools, so it would otherwise both inject a deselected
   *  or hidden server's `serverInstructions` and omit a spec-pinned server's. */
  const sortedMcpServers = orderNames(req.config, mcpServers);
  if (requestAgent != null && Array.isArray(requestAgent.mcp)) {
    publishEphemeralMCPServers(requestAgent, sortedMcpServers);
  }
  /** Spec flags are defaults an explicit request toggle overrides. Same
   *  downstream gating as persisted agents still applies: `createRun` only
   *  equips `ask_user_question` when the request is HITL-capable, the agent is
   *  not a subagent, and the admin hasn't excluded it. */
  const tools: string[] = resolveEphemeralTools(ephemeralAgent, modelSpec);

  if (sortedMcpServers.length > 0) {
    const serverToolKeys = await mapWithConcurrency(
      sortedMcpServers,
      getLookupConcurrency(req.config, 'mcpCatalogLookups'),
      async (mcpServer): Promise<string[]> => {
        /** Address durable catalogs by the effective request overlay; request-scoped
         *  overlays still expand fresh through `mcp_all`. */
        const rawOverlayConfig = req.config?.mcpConfig?.[mcpServer];
        const overlayConfig = rawOverlayConfig
          ? validateMCPServerConfig(rawOverlayConfig)
          : undefined;
        const serverTools =
          overlayConfig && requiresEphemeralUserConnection(overlayConfig)
            ? null
            : await deps.getMCPServerTools(userId, mcpServer, overlayConfig, capabilityProfile);
        return serverTools
          ? orderNames(req.config, Object.keys(serverTools))
          : [`${mcp_all}${mcp_delimiter}${mcpServer}`];
      },
    );
    for (const keys of serverToolKeys) {
      tools.push(...keys);
    }
  }

  // Get endpoint config for custom parameter schema and modelDisplayLabel fallback
  const appConfig = req.config;
  const endpoints = appConfig?.endpoints;
  let endpointConfig = endpoints?.[endpoint as keyof typeof endpoints];
  if (!isAgentsEndpoint(endpoint) && !endpointConfig) {
    try {
      endpointConfig = getCustomEndpointConfig({ endpoint, appConfig });
    } catch (err) {
      logger.error('[loadEphemeralAgent] Error getting custom endpoint config', err);
    }
  }

  const defaultParamsEndpoint = (
    endpointConfig as { customParams?: { defaultParamsEndpoint?: string } } | undefined
  )?.customParams?.defaultParamsEndpoint;
  const acceptsSystem = usesBedrockSystemField(endpoint, defaultParamsEndpoint);
  const enforceModelSpec = Boolean(
    (modelSpecs as { list?: TModelSpec[]; enforce?: boolean } | undefined)?.list?.length &&
      (modelSpecs as { enforce?: boolean } | undefined)?.enforce === true,
  );
  const {
    promptPrefix: modelPromptPrefix,
    system: modelSystem,
    ...restModelParameters
  } = model_parameters as ModelParametersWithInstructions;
  let safeModelParameters: Record<string, unknown> = restModelParameters;
  if (!acceptsSystem && modelSystem !== undefined) {
    safeModelParameters = { ...restModelParameters, system: modelSystem };
  }
  const fallbackInstructions = enforceModelSpec
    ? undefined
    : resolveEphemeralInstructions({
        endpoint,
        defaultParamsEndpoint,
        model,
        promptPrefix: req.body?.promptPrefix,
        system: req.body?.system,
      });
  const instructions = resolveEphemeralInstructions({
    endpoint,
    defaultParamsEndpoint,
    model,
    promptPrefix: modelPromptPrefix,
    system: modelSystem,
    fallback: fallbackInstructions,
  });

  const sender = getEphemeralSender({
    modelLabel: (model_parameters as AgentModelParameters & { modelLabel?: string })?.modelLabel,
    specLabel: modelSpec?.label,
    modelDisplayLabel: (endpointConfig as { modelDisplayLabel?: string } | undefined)
      ?.modelDisplayLabel,
  });

  // Encode ephemeral agent ID with endpoint, model, and computed sender for display
  const ephemeralId = encodeEphemeralAgentId({
    endpoint,
    model: model as string,
    sender,
  });

  const result: Partial<Agent> = {
    id: ephemeralId,
    instructions,
    provider: endpoint,
    model_parameters: safeModelParameters as AgentModelParameters,
    model,
    tools,
  };

  const toggleToolOptions = synthesizeToggleToolOptions({ ephemeralAgent, modelSpec });
  if (toggleToolOptions) {
    result.tool_options = toggleToolOptions;
  }

  const artifacts = normalizeArtifactMode(
    resolveSpecArtifacts(ephemeralAgent?.artifacts, modelSpec?.artifacts),
  );
  if (artifacts != null) {
    result.artifacts = artifacts;
  }
  if (modelSpec?.subagents) {
    result.subagents = modelSpec.subagents;
  }
  if (modelSpec && Object.prototype.hasOwnProperty.call(modelSpec, 'skills')) {
    const skillsEnabled = resolveSpecSkillsEnabled(ephemeralAgent?.skills, modelSpec.skills);
    result.skills_enabled = skillsEnabled;
    if (!skillsEnabled || Array.isArray(modelSpec.skills)) {
      result.skills = [];
    }
  }
  return result as Agent;
}

/**
 * Treats a Marketplace copy a takedown disabled as not found. The flag rides on the document
 * every agent load path already reads, so each of them calls this on what it loaded.
 */
export function withoutDisabledCopy<T extends { marketplace?: { disabled?: boolean } | null }>(
  agent: T | null | undefined,
): T | null {
  return !agent || agent.marketplace?.disabled === true ? null : agent;
}

/** Wraps a `getAgent` lookup so a takedown-disabled Marketplace copy resolves to `null`. */
export function createMarketplaceAwareAgentLoader<
  Q,
  T extends { marketplace?: { disabled?: boolean } | null },
>(getAgent: (query: Q) => Promise<T | null | undefined>): (query: Q) => Promise<T | null> {
  return async (query: Q): Promise<T | null> => withoutDisabledCopy(await getAgent(query));
}

/**
 * Load an agent based on the provided ID.
 * For ephemeral agents, builds a synthetic agent from request parameters.
 * For persistent agents, fetches from the database.
 */
export async function loadAgent(
  params: LoadAgentParams,
  deps: LoadAgentDeps,
): Promise<Agent | null> {
  const { req, spec, agent_id, endpoint, model_parameters } = params;
  if (!agent_id) {
    return null;
  }
  if (isEphemeralAgentId(agent_id)) {
    return loadEphemeralAgent({ req, spec, endpoint, model_parameters }, deps);
  }
  const agent = withoutDisabledCopy(await deps.getAgent({ id: agent_id }));

  if (!agent) {
    return null;
  }

  agent.version ??= agent.versions?.length ?? 0;
  return agent;
}

/** Resolve the primary chat agent after endpoint and model-spec options are applied. */
export async function loadPrimaryAgent(
  params: LoadAgentParams,
  deps: LoadAgentDeps,
): Promise<Agent | null> {
  const { req, agent_id, endpoint } = params;
  const agent = takeAuthorizedPrimaryAgent(req, agent_id);
  if (agent && isAgentsEndpoint(endpoint) && !isEphemeralAgentId(agent_id)) {
    return withoutDisabledCopy(agent);
  }
  return loadAgent(params, deps);
}
