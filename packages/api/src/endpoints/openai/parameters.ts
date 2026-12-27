import { EModelEndpoint } from 'librechat-data-provider';
import type { TAzureGroupMap, TAzureModelConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';

/** Native OpenAI accepts only the options below. Azure groups own their overrides. */
export function getOpenAIEndpointParameters(
  appConfig: AppConfig | undefined,
  endpoint: string,
  model?: string,
) {
  if (endpoint === EModelEndpoint.openAI) {
    const { prompt_cache_options, useResponsesApi } = appConfig?.endpoints?.openAI?.addParams ?? {};
    const addParams = {
      ...(prompt_cache_options != null && { prompt_cache_options }),
      ...(useResponsesApi != null && { useResponsesApi }),
    };
    return { addParams: Object.keys(addParams).length > 0 ? addParams : undefined };
  }
  const { group, config } = getAzureModelConfig(appConfig, endpoint, model);
  return {
    addParams: group?.addParams,
    dropParams: group?.dropParams,
    reasoningEfforts: typeof config === 'object' ? config.reasoningEfforts : undefined,
  };
}

/** The Azure group serving `model`, and that model's own entry in it. */
export function getAzureModelConfig(
  appConfig: AppConfig | undefined,
  endpoint: string,
  model?: string,
): { name?: string; group?: TAzureGroupMap[string]; config?: TAzureModelConfig } {
  const azure =
    endpoint === EModelEndpoint.azureOpenAI ? appConfig?.endpoints?.azureOpenAI : undefined;
  const groupName = model ? azure?.modelGroupMap[model]?.group : undefined;
  const group = groupName ? azure?.groupMap[groupName] : undefined;
  const config = model ? group?.models?.[model] : undefined;
  return { name: groupName, group, config };
}
