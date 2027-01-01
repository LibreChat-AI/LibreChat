import keyBy from 'lodash/keyBy';
import {
  agentParamSettings,
  mistralAgentSettings,
  clampSettingRange,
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
  SettingRange,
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
  /** Control definitions before model and role visibility rules are applied. */
  parameters: SettingDefinition[];
  /** Recognized keys, including provider fields without a control. */
  parameterKeys: ReadonlySet<string>;
  /** The subset that gets a control. Model-hidden and role-gated parameters are absent. */
  visibleParameters: SettingDefinition[];
  /** Whether the agent or endpoint config currently requests provider-native web search. */
  nativeWebSearchRequested: boolean;
  schemaResolved: boolean;
  profile: ReturnType<typeof resolveAgentParameterProfile>;
  controlKey: (key: string) => string;
  overrides: Record<string, { range?: SettingRange }>;
  drops: ReadonlySet<string>;
};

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
  const profile = resolveAgentParameterProfile(
    endpoint === EModelEndpoint.custom ? (config?.provider ?? provider) : endpoint,
    customParams,
    model,
  );
  const { family, openRouter, fields, maxTemperature } = profile;
  // An absent custom catalog may still be loading, including its provider override.
  const unresolved =
    config == null &&
    endpoint !== EModelEndpoint.bedrock &&
    !Object.hasOwn(agentParamSettings, endpoint);
  const configured = customParams?.defaultParamsEndpoint ?? endpoint;
  let columns: string = family;
  let controlFamily = family;
  if (openRouter) {
    columns = 'openrouter';
  } else if (family === 'openai') {
    columns =
      configured === EModelEndpoint.openAI || configured === EModelEndpoint.azureOpenAI
        ? configured
        : EModelEndpoint.custom;
  } else if (family === 'bedrock' && endpoint === EModelEndpoint.custom) {
    // A custom endpoint named Bedrock need not have vendor.model IDs.
    columns = configured;
    controlFamily = resolveAgentParameterProfile(columns).family;
  }
  const [combinedKey, endpointKey] = getSettingsKeys(columns, model);
  const canonical = (key: string) => agentParameterKey(key, controlFamily);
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
  const defaults =
    family === 'mistral'
      ? mistralAgentSettings
      : (agentParamSettings[combinedKey] ?? agentParamSettings[endpointKey]);
  const defaultParams = unresolved ? undefined : defaults;
  const overriddenParams = customParams?.paramDefinitions?.map((param) =>
    param.key == null ? param : { ...param, key: canonical(param.key) },
  );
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
  const parameterKeys = new Set([
    ...Object.keys(fields).map(canonical),
    ...declaredExtras.map(({ key }) => key),
  ]);
  if (family === 'bedrock') {
    parameterKeys.add('additionalModelRequestFields');
  }
  for (const key of dropParamsSet) {
    parameterKeys.delete(key);
  }
  const endpointParams = [...(defaultParams ?? []), ...declaredExtras].filter(
    (param) => param != null && parameterKeys.has(param.key),
  );
  const applyOverride = (param: SettingDefinition) => {
    const setting = (overriddenParamsMap[param.key] as SettingDefinition) ?? param;
    // Google columns can supply an automatic budget that another provider refuses.
    if (
      setting.key === 'thinkingBudget' &&
      setting.range &&
      setting.range.min < 0 &&
      !fields.thinkingBudget.safeParse(setting.range.min).success
    ) {
      return { ...setting, range: { ...setting.range, min: 0 } };
    }
    // A compact definition inherits the chat range, which can exceed the agent limit.
    if (setting.key !== 'temperature' || !setting.range) {
      return setting;
    }
    const min = Math.max(0, setting.range.min);
    const max = Math.min(maxTemperature, setting.range.max);
    if (min === setting.range.min && max === setting.range.max) {
      return setting;
    }
    return { ...setting, range: { ...setting.range, min, max } };
  };
  const parameters = endpointParams.map(applyOverride);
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
    profile,
    controlKey: canonical,
    overrides: overriddenParamsMap,
    drops: dropParamsSet,
    schemaResolved,
    parameters,
    parameterKeys,
    visibleParameters,
    nativeWebSearchRequested,
  };
}

function limitValue(value: unknown, key: string, settings: ResolvedAgentParameterSettings) {
  if (typeof value !== 'number' && typeof value !== 'string') {
    return value;
  }
  const setting = settings.parameters.find((param) => param.key === key);
  // Older agents can carry numeric input as text.
  if (typeof value === 'string' && (setting?.type !== 'number' || value.trim() === '')) {
    return value;
  }

  const { fields, family } = settings.profile;
  const field = fields[agentParameterKey(key, family)];
  const range = settings.overrides[key]?.range;
  const number = Number(value);
  const candidate = range ? clampSettingRange(number, range) : number;
  // A generic UI range can be narrower than the provider's. Only clamp a
  // stored value to it if the provider would otherwise refuse the value.
  if (!field || field.safeParse(candidate).success) {
    return candidate === number ? value : candidate;
  }
  if (setting?.range) {
    const clamped = clampSettingRange(candidate, setting.range);
    if (field.safeParse(clamped).success) {
      return clamped;
    }
  }
  return undefined;
}

export function pruneAgentModelParameters(
  currentParameters: AgentModelParameters | undefined,
  settings: ResolvedAgentParameterSettings,
  mode: 'draft' | 'compare' | 'submit' = 'submit',
): AgentModelParameters {
  const current = currentParameters ?? ({} as AgentModelParameters);
  if (!settings.schemaResolved) {
    return current;
  }

  let result: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(current)) {
    if (key === 'model' || value == null) continue;
    const target = settings.controlKey(key);
    if (!settings.parameterKeys.has(target)) {
      // Remember inactive settings while switching providers. Only explicit drops
      // and the reset action remove them from the open form.
      if (mode === 'draft' && !settings.drops.has(target)) continue;
      result ??= { ...current };
      delete result[key];
      continue;
    }

    const next = mode === 'submit' ? limitValue(value, target, settings) : value;
    if (key === target && next === value) continue;
    result ??= { ...current };
    delete result[key];
    // Match the server: an explicit value under the target spelling wins.
    if (next !== undefined && (key === target || result[target] == null)) {
      result[target] = next;
    }
  }
  return (result ?? current) as AgentModelParameters;
}
