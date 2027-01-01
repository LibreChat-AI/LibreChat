import keyBy from 'lodash/keyBy';
import {
  agentParamSettings,
  tConversationSchema,
  EModelEndpoint,
  applyModelAwareDefaults,
  agentParameterKey,
  resolveAgentParameterProfile,
  getSettingsKeys,
  normalizeEndpointName,
  resolveModelCatalogKey,
  resolveDropParamsUIKeys,
  ReasoningParameterFormat,
} from 'librechat-data-provider';
import type {
  ParameterFamily,
  AgentModelParameters,
  SettingDefinition,
  TModelReasoning,
  TEndpointsConfig,
  TStartupConfig,
} from 'librechat-data-provider';

export type AgentParameterConfig = {
  endpointsConfig?: TEndpointsConfig | null;
  startupConfig?: Pick<TStartupConfig, 'endpointsDropParamsMap'> | null;
};

export type ResolvedAgentParameterSettings = {
  /**
   * Every parameter the endpoint schema defines after administrator drops. Pruning reads
   * this, so a value hidden by the model or role is still recognised and preserved:
   * dropping it here would delete another user's configuration on an unrelated
   * save by someone without the permission.
   */
  parameters: SettingDefinition[];
  /** Recognized keys, including provider fields without a control. */
  parameterKeys: ReadonlySet<string>;
  /** The subset that gets a control. Model-hidden and role-gated parameters are absent. */
  visibleParameters: SettingDefinition[];
  /** Whether the agent or endpoint config currently requests provider-native web search. */
  nativeWebSearchRequested: boolean;
  schemaResolved: boolean;
  family: ParameterFamily;
  drops: ReadonlySet<string>;
};

const NON_CONTROL_PARAMETER_KEYS = new Set<keyof AgentModelParameters>(['model']);
const REASONING_PARAMETER_KEYS = new Set([
  'include_reasoning',
  'reasoning_effort',
  'reasoning_summary',
  'reasoning_mode',
  'reasoning_context',
]);

export function resolveAgentParameterSettings({
  endpointsConfig,
  model,
  provider,
  startupConfig,
  webSearchAllowed,
  webSearch,
  modelReasoning,
}: AgentParameterConfig & {
  model: string;
  provider: string;
  /** `WEB_SEARCH.USE`. `web_search` is a default model parameter for the OpenAI,
   *  Anthropic and Google column sets, so without this the builder offers a
   *  switch the server will refuse. Narrows `visibleParameters` only. */
  webSearchAllowed: boolean;
  webSearch?: boolean | null;
  /** Provider-reported efforts for `model` on an OpenRouter endpoint; `undefined` while unknown. */
  modelReasoning?: TModelReasoning | null;
}): ResolvedAgentParameterSettings {
  const resolvedEndpointsConfig = endpointsConfig ?? {};
  const parameterEndpoint = resolveModelCatalogKey(provider, resolvedEndpointsConfig);
  const config = resolvedEndpointsConfig[parameterEndpoint];
  const customParams = config?.customParams;
  const endpoint = config?.type ?? parameterEndpoint;
  const { family, openRouter } = resolveAgentParameterProfile(
    endpoint === EModelEndpoint.custom ? (config?.provider ?? provider) : endpoint,
    customParams,
  );
  // An absent custom catalog may still be loading, including its provider override.
  const unresolved =
    config == null &&
    endpoint !== EModelEndpoint.bedrock &&
    (family === 'mistral' || !Object.hasOwn(agentParamSettings, endpoint));
  let profile: string = family;
  if (openRouter) {
    profile = 'openrouter';
  } else if (family === 'openai') {
    // Preserve native routing defaults for OpenAI and Azure settings.
    const configured = customParams?.defaultParamsEndpoint ?? endpoint;
    profile =
      configured === EModelEndpoint.openAI || configured === EModelEndpoint.azureOpenAI
        ? configured
        : EModelEndpoint.custom;
  }
  const [combinedKey, endpointKey] = getSettingsKeys(profile, model);
  const canonical = (key: string) => (family === 'mistral' ? agentParameterKey(key, family) : key);
  const dropParamsMap = startupConfig?.endpointsDropParamsMap;
  const dropParamsEntry =
    dropParamsMap?.[provider] ??
    dropParamsMap?.[normalizeEndpointName(provider)] ??
    dropParamsMap?.[parameterEndpoint];
  const resolvedDropParams = Array.isArray(dropParamsEntry)
    ? dropParamsEntry
    : dropParamsEntry?.[model];
  const dropParamsSet = resolveDropParamsUIKeys(
    Array.isArray(resolvedDropParams) ? resolvedDropParams.map(canonical) : undefined,
    endpointKey,
  );
  const defaultParams = unresolved
    ? undefined
    : (agentParamSettings[combinedKey] ?? agentParamSettings[endpointKey]);
  const definitions = customParams?.paramDefinitions;
  const overriddenParams =
    family === 'mistral'
      ? definitions?.map((param) =>
          param.key == null ? param : { ...param, key: canonical(param.key) },
        )
      : definitions;
  const overriddenParamsMap = keyBy(overriddenParams ?? [], 'key');
  /** Keep endpoint-recognized keys independent of model visibility. Only explicit
   * administrator drops remove keys from the schema used by both save paths. */
  const declaredExtras = (overriddenParams ?? []).filter(
    (param): param is SettingDefinition =>
      param.key != null &&
      param.type != null &&
      param.component != null &&
      !Object.prototype.hasOwnProperty.call(tConversationSchema.shape, param.key),
  );
  const endpointParams = [...(defaultParams ?? []), ...declaredExtras].filter(
    (param) => param != null && !dropParamsSet.has(param.key),
  );
  const applyOverride = (param: SettingDefinition) =>
    (overriddenParamsMap[param.key] as SettingDefinition) ?? param;
  const parameters = endpointParams.map(applyOverride);
  const parameterKeys = new Set(parameters.map((param) => param.key));
  if (family === 'mistral' && !dropParamsSet.has('promptPrefix')) {
    parameterKeys.add('promptPrefix');
  }
  if (
    endpointKey === EModelEndpoint.bedrock &&
    !dropParamsSet.has('additionalModelRequestFields')
  ) {
    parameterKeys.add('additionalModelRequestFields');
  }
  const visibleParameters = applyModelAwareDefaults(
    endpointParams,
    endpointKey,
    model,
    resolvedEndpointsConfig[parameterEndpoint]?.responsesApiRouting,
    modelReasoning,
    webSearch,
  )
    .map(applyOverride)
    .filter((param) => param.key !== 'web_search' || webSearchAllowed)
    .filter(
      (param) =>
        customParams?.reasoningFormat !== ReasoningParameterFormat.disabled ||
        !REASONING_PARAMETER_KEYS.has(param.key),
    );

  const schemaResolved = defaultParams != null || overriddenParams != null;
  const webSearchParam = parameters.find((param) => param.key === 'web_search');
  const configWebSearch = resolvedEndpointsConfig[parameterEndpoint]?.nativeWebSearch;
  let configuredWebSearch: boolean | undefined;
  if (typeof configWebSearch === 'boolean') {
    configuredWebSearch = configWebSearch;
  } else if (model) {
    configuredWebSearch = configWebSearch?.[model];
  }
  let nativeWebSearchRequested = webSearch === true && (webSearchParam != null || !schemaResolved);
  if (webSearch === undefined && webSearchParam?.default === true) {
    nativeWebSearchRequested = true;
  }
  if (typeof configuredWebSearch === 'boolean') {
    nativeWebSearchRequested = configuredWebSearch;
  }
  if (dropParamsSet.has('web_search')) {
    nativeWebSearchRequested = false;
  }

  return {
    family,
    drops: dropParamsSet,
    schemaResolved,
    parameters,
    parameterKeys,
    visibleParameters,
    nativeWebSearchRequested,
  };
}

export function pruneAgentModelParameters(
  currentParameters: AgentModelParameters | undefined,
  settings: ResolvedAgentParameterSettings,
): AgentModelParameters {
  const normalizedParameters = currentParameters ?? ({} as AgentModelParameters);
  if (!settings.schemaResolved) {
    return normalizedParameters;
  }

  const currentKeys = Object.keys(normalizedParameters) as Array<keyof AgentModelParameters>;
  let prunedParameters: Record<string, unknown> | undefined;

  for (const key of currentKeys) {
    if (
      NON_CONTROL_PARAMETER_KEYS.has(key) ||
      settings.parameterKeys.has(key) ||
      normalizedParameters[key] == null
    ) {
      continue;
    }

    prunedParameters ??= { ...normalizedParameters };
    if (settings.family === 'mistral') {
      const target = agentParameterKey(key, settings.family);
      if (settings.parameterKeys.has(target) && prunedParameters[target] == null) {
        prunedParameters[target] = normalizedParameters[key];
      }
    }
    delete prunedParameters[key];
  }

  return (prunedParameters ?? normalizedParameters) as AgentModelParameters;
}
