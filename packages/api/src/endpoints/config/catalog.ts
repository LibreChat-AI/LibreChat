import { logger } from '@librechat/data-schemas';
import { EModelEndpoint, getEnabledEndpoints } from 'librechat-data-provider';
import type { TConfig, TEndpointsConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types';
import { getSafeErrorMetadata } from '~/utils/errors';

type Entry = Partial<TConfig> & Record<string, unknown>;

type CatalogDeps = {
  config: Partial<Record<EModelEndpoint, Entry | false | null>>;
  loadAsyncEndpoints: (config: AppConfig) => Promise<{ google: Entry | false }>;
  enabled?: typeof getEnabledEndpoints;
};

export function createDefaultEndpointsLoader({
  config,
  loadAsyncEndpoints,
  enabled = getEnabledEndpoints,
}: CatalogDeps): (appConfig: AppConfig, selected?: string) => Promise<Record<string, Entry>> {
  return async (appConfig: AppConfig, selected?: string) => {
    const endpoints = enabled();
    const { google } =
      (selected == null || selected === EModelEndpoint.google) &&
      endpoints.includes(EModelEndpoint.google)
        ? await loadAsyncEndpoints(appConfig)
        : { google: false as const };

    const catalog: CatalogDeps['config'] = {
      [EModelEndpoint.openAI]: config[EModelEndpoint.openAI],
      [EModelEndpoint.agents]: config[EModelEndpoint.agents],
      [EModelEndpoint.assistants]: config[EModelEndpoint.assistants],
      [EModelEndpoint.azureAssistants]: config[EModelEndpoint.azureAssistants],
      [EModelEndpoint.azureOpenAI]: config[EModelEndpoint.azureOpenAI],
      [EModelEndpoint.google]: google,
      [EModelEndpoint.anthropic]: config[EModelEndpoint.anthropic],
      [EModelEndpoint.bedrock]: config[EModelEndpoint.bedrock],
    };

    const result: Record<string, Entry> = {};
    endpoints.forEach((key, order) => {
      const entry = catalog[key as EModelEndpoint];
      if ((selected == null || key === selected) && entry) {
        result[key] = { ...entry, order };
      }
    });
    return result;
  };
}

export async function loadChatEndpointConfig(
  req: ServerRequest,
  endpoint: unknown,
  load: (req: ServerRequest, name: string) => Promise<TEndpointsConfig>,
): Promise<TEndpointsConfig | undefined> {
  if (typeof endpoint !== 'string' || !endpoint) {
    return;
  }
  try {
    return await load(req, endpoint);
  } catch (error) {
    logger.error(
      'Error fetching endpoints config in buildEndpointOption',
      getSafeErrorMetadata(error),
    );
  }
}
