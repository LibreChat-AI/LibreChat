import {
  AuthType,
  CODE_APPROVAL_MODES,
  DEFAULT_AGENT_CODE_ENVIRONMENT_CHOICES,
  EModelEndpoint,
  isAgentsEndpoint,
  AgentCapabilities,
  orderEndpointsConfig,
  defaultAgentCapabilities,
  resolveSkillLearningConfig,
} from 'librechat-data-provider';
import type {
  TConfig,
  TAzureConfig,
  TAzureGroupMap,
  TEndpointsConfig,
} from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { RequestBody, TCustomEndpointsConfig } from '~/types';
import type { GetAppConfigOptions } from '~/app/service';
import type { TurnCaller } from '~/agents/scope';
import { loadCustomEndpointsConfig as defaultLoadCustomEndpoints } from '~/endpoints/custom';
import { ARTIFACT_TOOLS_MARKER, isArtifactToolsConfigured } from '~/exhibit/tools/register';
import { isCodeEnvironmentSelectionEnabled } from '~/code/protocol';
import { areEventsConfigured } from '~/agents/events/configured';
import { areSchedulesConfigured } from '~/schedules/configured';
import { getServingConfig } from '~/agents/a2a/server/config';
import { getAppConfigOptionsFromUser } from '~/app/service';
import { followLimits } from '~/agents/events/settings';
import { listA2AAgents } from '~/agents/a2a/context';
import { getResponsesApiRouting } from './responses';

type PartialEndpointEntry = Partial<TConfig> & Record<string, unknown>;
type DefaultEndpointsResult = Record<string, PartialEndpointEntry | false | null>;
type MutableEndpointsConfig = Record<string, PartialEndpointEntry | false | null | undefined>;

export interface EndpointsConfigDeps {
  getAppConfig: (params: GetAppConfigOptions) => Promise<AppConfig>;
  loadDefaultEndpointsConfig: (
    appConfig: AppConfig,
    endpoint?: string,
  ) => Promise<DefaultEndpointsResult>;
  loadCustomEndpointsConfig?: (
    custom: unknown,
    endpoint?: string,
  ) => TCustomEndpointsConfig | undefined;
}

/** Only the model names and efforts reach the client; deployment details stay server-side. */
function getAzureModelReasoningEfforts(
  groupMap: TAzureGroupMap = {},
): Pick<TConfig, 'modelReasoningEfforts'> {
  const declared = Object.values(groupMap).flatMap((group) =>
    Object.entries(group?.models ?? {}).flatMap(([model, config]) =>
      typeof config === 'object' && config.reasoningEfforts != null
        ? [[model, config.reasoningEfforts] as const]
        : [],
    ),
  );
  return declared.length > 0 ? { modelReasoningEfforts: Object.fromEntries(declared) } : {};
}

/** Only the model names and booleans reach the client; raw `addParams` stay server-side. */
function getAzureNativeWebSearch(
  azure?: Partial<Pick<TAzureConfig, 'groupMap' | 'modelGroupMap'>>,
): Pick<TConfig, 'nativeWebSearch'> {
  const groupMap = azure?.groupMap ?? {};
  const resolveGroup = (group?: TAzureGroupMap[string]): boolean | undefined => {
    if (group?.dropParams?.includes('web_search')) {
      return false;
    }
    return typeof group?.addParams?.web_search === 'boolean'
      ? group.addParams.web_search
      : undefined;
  };
  const entries: Array<[string, boolean]> = [];
  const modelGroupMap = azure?.modelGroupMap;
  if (modelGroupMap && Object.keys(modelGroupMap).length > 0) {
    for (const [model, mapping] of Object.entries(modelGroupMap)) {
      const resolved = resolveGroup(mapping?.group ? groupMap[mapping.group] : undefined);
      if (resolved !== undefined) {
        entries.push([model, resolved]);
      }
    }
  } else {
    for (const group of Object.values(groupMap)) {
      const resolved = resolveGroup(group);
      if (resolved === undefined) {
        continue;
      }
      for (const model of Object.keys(group?.models ?? {})) {
        entries.push([model, resolved]);
      }
    }
  }
  return entries.length > 0 ? { nativeWebSearch: Object.fromEntries(entries) } : {};
}

/** A capability check also reads which endpoint the body names. */
type CapabilityCaller = TurnCaller & { body?: Pick<RequestBody, 'endpoint' | 'endpointType'> };

export function createEndpointsConfigService(deps: EndpointsConfigDeps): {
  /** Return the catalog, or just the entry for an exact catalog key when supplied. */
  getEndpointsConfig: (req: TurnCaller, endpoint?: string) => Promise<TEndpointsConfig>;
  checkCapability: (req: CapabilityCaller, capability: AgentCapabilities) => Promise<boolean>;
} {
  const {
    getAppConfig,
    loadDefaultEndpointsConfig,
    loadCustomEndpointsConfig = defaultLoadCustomEndpoints,
  } = deps;

  async function getEndpointsConfig(req: TurnCaller, selected?: string): Promise<TEndpointsConfig> {
    const appConfig = req.config ?? (await getAppConfig(getAppConfigOptionsFromUser(req.user)));
    const defaultEndpointsConfig = await loadDefaultEndpointsConfig(appConfig, selected);
    const customEndpointsConfig = loadCustomEndpointsConfig(appConfig?.endpoints?.custom, selected);

    const mergedConfig: MutableEndpointsConfig = {
      ...defaultEndpointsConfig,
      ...customEndpointsConfig,
    };

    if (
      (selected == null || selected === EModelEndpoint.azureOpenAI) &&
      appConfig.endpoints?.[EModelEndpoint.azureOpenAI]
    ) {
      mergedConfig[EModelEndpoint.azureOpenAI] = {
        userProvide: false,
        ...getAzureModelReasoningEfforts(appConfig.endpoints[EModelEndpoint.azureOpenAI].groupMap),
        ...getAzureNativeWebSearch(appConfig.endpoints[EModelEndpoint.azureOpenAI]),
      };
    }

    for (const endpoint of [EModelEndpoint.openAI, EModelEndpoint.azureOpenAI] as const) {
      const entry = mergedConfig[endpoint];
      if (entry)
        mergedConfig[endpoint] = {
          ...entry,
          responsesApiRouting: getResponsesApiRouting(appConfig, endpoint),
        };
    }

    if (
      (selected == null || selected === EModelEndpoint.anthropic) &&
      appConfig.endpoints?.[EModelEndpoint.anthropic]?.vertexConfig?.enabled
    ) {
      mergedConfig[EModelEndpoint.anthropic] = { userProvide: false };
    }

    if (mergedConfig[EModelEndpoint.agents] && appConfig?.endpoints?.[EModelEndpoint.agents]) {
      const {
        channels,
        disableBuilder,
        capabilities,
        defaultDeferLoading,
        allowedProviders,
        statefulCodeSessions,
        maxSubagents,
        recursionLimit,
        maxRecursionLimit,
        fileSharing,
        linkedInstructions,
        schedule,
        subscribe,
        events,
        skills,
      } = appConfig.endpoints[EModelEndpoint.agents];
      const a2aAgents = listA2AAgents(appConfig.endpoints[EModelEndpoint.agents], req.user?.role);
      const learning = resolveSkillLearningConfig(skills?.learning);
      const toolApproval = appConfig.endpoints[EModelEndpoint.agents].toolApproval;
      /** Only advertise Accept edits when the endpoint fallback cannot force every
       * unmatched tool back to Ask/Deny. Explicit rules and hooks remain free to
       * tighten individual actions after the user selects the broader mode. */
      let approvalModes = [...CODE_APPROVAL_MODES];
      if (toolApproval?.enabled === false) {
        approvalModes = [];
      } else if (toolApproval?.enabled === true && toolApproval.mode !== 'bypass') {
        approvalModes = ['ask'];
      }
      const clientStatefulCodeSessions = statefulCodeSessions
        ? {
            allowedEnvironments: statefulCodeSessions.allowedEnvironments,
            ...(isCodeEnvironmentSelectionEnabled(statefulCodeSessions.allowEnvironmentSelection)
              ? {
                  allowEnvironmentSelection: true,
                  maxEnvironmentChoices:
                    statefulCodeSessions.maxEnvironmentChoices ??
                    DEFAULT_AGENT_CODE_ENVIRONMENT_CHOICES,
                }
              : {}),
            approvalsEnabled: toolApproval?.enabled !== false,
            approvalModes,
            environments: statefulCodeSessions.environments
              ?.filter(
                (environment) =>
                  !(
                    environment.pairing?.allowPrincipalWorkers === true &&
                    environment.pairing.workerId == null &&
                    environment.workerId == null
                  ),
              )
              .map(({ id, name, type, default: isDefault, configSchema, settings }) => ({
                id,
                name,
                type,
                default: isDefault,
                configSchema,
                settings,
              })),
          }
        : undefined;
      mergedConfig[EModelEndpoint.agents] = {
        ...mergedConfig[EModelEndpoint.agents],
        channels: {
          enabled: channels?.enabled === true,
          ...(channels?.enabled === true &&
            channels.discord?.enabled === true && { discord: { enabled: true } }),
        },
        allowedProviders,
        disableBuilder,
        recursionLimit,
        maxRecursionLimit,
        /** Advertised only where it works, so nobody is offered a switch without effect. */
        capabilities: capabilities?.filter(
          (name) =>
            (name !== ARTIFACT_TOOLS_MARKER || isArtifactToolsConfigured(appConfig)) &&
            (name !== AgentCapabilities.schedule || areSchedulesConfigured(appConfig)) &&
            (name !== AgentCapabilities.subscribe || areEventsConfigured(appConfig)),
        ),
        /** The operator's limits, which an agent's own cannot loosen. */
        ...(schedule && {
          schedule: {
            maxPerChat: schedule.maxPerChat,
            minIntervalMinutes: schedule.minIntervalMinutes,
            maxDays: schedule.maxDays,
          },
        }),
        ...(areEventsConfigured(appConfig) && { subscribe: followLimits(events, subscribe) }),
        statefulCodeSessions: clientStatefulCodeSessions,
        maxSubagents,
        fileSharing,
        /** Only the switch reaches the client; the budget/cache fields stay server-side. */
        linkedInstructions: {
          langfuse: { enabled: linkedInstructions?.langfuse?.enabled === true },
        },
        /** Only the switch and ceiling reach the client; the limits stay server-side. */
        skills: { learning: { enabled: learning.enabled, maxMode: learning.maxMode } },
        /** For tabs that still run the page of the last release, which else resolves dates itself. */
        stableContext: true,
        ...(defaultDeferLoading === true && { defaultDeferLoading: true }),
        ...(a2aAgents.length > 0 && { a2aAgents }),
        ...(getServingConfig(appConfig) && { a2aServing: true }),
        toolApproval: {
          enabled: toolApproval?.enabled === true,
          agentModes: toolApproval?.enabled === true && toolApproval.agentModes === true,
          mode: toolApproval?.mode,
          allow: toolApproval?.allow,
          deny: toolApproval?.deny,
          ask: toolApproval?.ask,
        },
      };
    }

    if (mergedConfig[EModelEndpoint.bedrock] && appConfig?.endpoints?.[EModelEndpoint.bedrock]) {
      const { availableRegions } = appConfig.endpoints[EModelEndpoint.bedrock] as {
        availableRegions?: string[];
      };
      mergedConfig[EModelEndpoint.bedrock] = {
        ...mergedConfig[EModelEndpoint.bedrock],
        availableRegions,
      };
    }

    if (mergedConfig[EModelEndpoint.bedrock]) {
      mergedConfig[EModelEndpoint.bedrock] = {
        ...mergedConfig[EModelEndpoint.bedrock],
        userProvideAccessKeyId: process.env.BEDROCK_AWS_ACCESS_KEY_ID === AuthType.USER_PROVIDED,
        userProvideSecretAccessKey:
          process.env.BEDROCK_AWS_SECRET_ACCESS_KEY === AuthType.USER_PROVIDED,
        userProvideSessionToken: process.env.BEDROCK_AWS_SESSION_TOKEN === AuthType.USER_PROVIDED,
        userProvideBearerToken: process.env.BEDROCK_AWS_BEARER_TOKEN === AuthType.USER_PROVIDED,
      };
    }

    return orderEndpointsConfig(mergedConfig as TEndpointsConfig);
  }

  async function checkCapability(
    req: CapabilityCaller,
    capability: AgentCapabilities,
  ): Promise<boolean> {
    const isAgents = isAgentsEndpoint(req.body?.endpointType || req.body?.endpoint);
    const endpointsConfig = await getEndpointsConfig(req);
    const capabilities =
      isAgents || endpointsConfig?.[EModelEndpoint.agents]?.capabilities != null
        ? (endpointsConfig?.[EModelEndpoint.agents]?.capabilities ?? [])
        : defaultAgentCapabilities;
    return capabilities.includes(capability);
  }

  return { getEndpointsConfig, checkCapability };
}
