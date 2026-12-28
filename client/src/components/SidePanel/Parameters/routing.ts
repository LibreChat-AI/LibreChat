import {
  KnownEndpoints,
  EModelEndpoint,
  getEndpointField,
  normalizeEndpointName,
  resolveModelCatalogKey,
  resolveDropParamsUIKeys,
} from 'librechat-data-provider';
import type { TEndpointsConfig, TStartupConfig, SettingDefinition } from 'librechat-data-provider';

export interface CustomWebSearchNoticeInput {
  provider?: string | null;
  endpointType?: string | null;
  model?: string | null;
  endpointsConfig?: TEndpointsConfig | null;
  startupConfig?: Pick<TStartupConfig, 'endpointsDropParamsMap'> | null;
  values?: { web_search?: boolean | null; useResponsesApi?: boolean | null } | null;
  webSearchVisible?: boolean;
}

/**
 * Reports whether enabling `web_search` will implicitly switch an OpenAI-compatible
 * custom endpoint from Chat Completions to the Responses API, matching the guard in
 * `getOpenAILLMConfig`.
 */
export function webSearchSwitchesCustomEndpoint({
  provider,
  endpointType,
  model,
  endpointsConfig,
  startupConfig,
  values,
  webSearchVisible = true,
}: CustomWebSearchNoticeInput): boolean {
  if (!webSearchVisible || !provider) {
    return false;
  }

  const config = endpointsConfig ?? {};
  const catalogKey = resolveModelCatalogKey(provider, config);
  const endpointConfig = config[catalogKey];
  const resolvedType = endpointType ?? getEndpointField(config, catalogKey, 'type');
  if (resolvedType !== EModelEndpoint.custom) {
    return false;
  }

  if (endpointConfig?.webSearchResponsesApi === false) {
    return false;
  }

  const customParams = endpointConfig?.customParams;
  const defaultParamsEndpoint = customParams?.defaultParamsEndpoint;
  if (endpointConfig?.webSearchResponsesApi !== true) {
    const isOpenRouter =
      defaultParamsEndpoint === KnownEndpoints.openrouter ||
      provider.toLowerCase().includes(KnownEndpoints.openrouter) ||
      catalogKey.toLowerCase().includes(KnownEndpoints.openrouter);
    if (isOpenRouter) {
      return false;
    }

    const usesOpenAIPath =
      defaultParamsEndpoint == null ||
      defaultParamsEndpoint === EModelEndpoint.custom ||
      defaultParamsEndpoint === EModelEndpoint.openAI ||
      defaultParamsEndpoint === EModelEndpoint.azureOpenAI;
    if (!usesOpenAIPath) {
      return false;
    }
  }

  const paramDefs = customParams?.paramDefinitions as Partial<SettingDefinition>[] | undefined;
  const customWebSearchDefault = paramDefs?.find((param) => param.key === 'web_search')?.default;
  const customResponsesDefault = paramDefs?.find(
    (param) => param.key === 'useResponsesApi',
  )?.default;

  const effectiveWebSearch = values?.web_search ?? customWebSearchDefault;
  if (effectiveWebSearch !== true) {
    return false;
  }

  const explicitResponsesApi =
    values?.useResponsesApi ??
    (typeof customResponsesDefault === 'boolean' ? customResponsesDefault : undefined);
  if (explicitResponsesApi != null) {
    return false;
  }

  const dropParamsMap = startupConfig?.endpointsDropParamsMap;
  const dropParamsEntry =
    dropParamsMap?.[provider] ??
    dropParamsMap?.[normalizeEndpointName(provider)] ??
    dropParamsMap?.[catalogKey];
  let resolvedDropParams: string[] | undefined;
  if (Array.isArray(dropParamsEntry)) {
    resolvedDropParams = dropParamsEntry;
  } else if (model) {
    resolvedDropParams = dropParamsEntry?.[model];
  }
  const dropParamsSet = resolveDropParamsUIKeys(
    Array.isArray(resolvedDropParams) ? resolvedDropParams : undefined,
    defaultParamsEndpoint ?? EModelEndpoint.custom,
  );
  if (dropParamsSet.has('web_search') || dropParamsSet.has('useResponsesApi')) {
    return false;
  }

  return true;
}
