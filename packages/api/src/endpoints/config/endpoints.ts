import {
  AuthType,
  CODE_APPROVAL_MODES,
  DEFAULT_AGENT_CODE_ENVIRONMENT_CHOICES,
  EModelEndpoint,
  isAgentsEndpoint,
  orderEndpointsConfig,
  defaultAgentCapabilities,
} from 'librechat-data-provider';
import type {
  TConfig,
  TAzureGroupMap,
  TEndpointsConfig,
  AgentCapabilities,
} from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { ServerRequest, TCustomEndpointsConfig } from '~/types';
import type { GetAppConfigOptions } from '~/app/service';
import { loadCustomEndpointsConfig as defaultLoadCustomEndpoints } from '~/endpoints/custom';
import { isCodeEnvironmentSelectionEnabled } from '~/code/protocol';
import { getAppConfigOptionsFromUser } from '~/app/service';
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

export function createEndpointsConfigService(deps: EndpointsConfigDeps): {
  /** Return the catalog, or just the entry for an exact catalog key when supplied. */
  getEndpointsConfig: (req: ServerRequest, endpoint?: string) => Promise<TEndpointsConfig>;
  checkCapability: (req: ServerRequest, capability: AgentCapabilities) => Promise<boolean>;
} {
  const {
    getAppConfig,
    loadDefaultEndpointsConfig,
    loadCustomEndpointsConfig = defaultLoadCustomEndpoints,
  } = deps;

  async function getEndpointsConfig(
    req: ServerRequest,
    selected?: string,
  ): Promise<TEndpointsConfig> {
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

    if (
      (selected == null || selected === EModelEndpoint.azureAssistants) &&
      appConfig.endpoints?.[EModelEndpoint.azureOpenAI]?.assistants
    ) {
      mergedConfig[EModelEndpoint.azureAssistants] = { userProvide: false };
    }

    if (
      mergedConfig[EModelEndpoint.assistants] &&
      appConfig?.endpoints?.[EModelEndpoint.assistants]
    ) {
      const { disableBuilder, retrievalModels, capabilities, version } =
        appConfig.endpoints[EModelEndpoint.assistants];
      mergedConfig[EModelEndpoint.assistants] = {
        ...mergedConfig[EModelEndpoint.assistants],
        version: version != null ? String(version) : undefined,
        retrievalModels,
        disableBuilder,
        capabilities,
      };
    }

    if (mergedConfig[EModelEndpoint.agents] && appConfig?.endpoints?.[EModelEndpoint.agents]) {
      const {
        channels,
        disableBuilder,
        capabilities,
        allowedProviders,
        statefulCodeSessions,
        maxSubagents,
        fileSharing,
        linkedInstructions,
        promptCache,
      } = appConfig.endpoints[EModelEndpoint.agents];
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
        capabilities,
        statefulCodeSessions: clientStatefulCodeSessions,
        maxSubagents,
        fileSharing,
        /** Only the switch reaches the client; the budget/cache fields stay server-side. */
        linkedInstructions: {
          langfuse: { enabled: linkedInstructions?.langfuse?.enabled === true },
        },
        ...(promptCache?.stableContext === true && { stableContext: true }),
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

    if (
      mergedConfig[EModelEndpoint.azureAssistants] &&
      appConfig?.endpoints?.[EModelEndpoint.azureAssistants]
    ) {
      const { disableBuilder, retrievalModels, capabilities, version } =
        appConfig.endpoints[EModelEndpoint.azureAssistants];
      mergedConfig[EModelEndpoint.azureAssistants] = {
        ...mergedConfig[EModelEndpoint.azureAssistants],
        version: version != null ? String(version) : undefined,
        retrievalModels,
        disableBuilder,
        capabilities,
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
    req: ServerRequest,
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
