import { Providers } from '@librechat/agents';
import { EModelEndpoint, extractEnvVariable } from 'librechat-data-provider';
import type { SummarizationConfig, TEndpoint } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import { getBuiltInBaseURL, isTrustedAzureEnvURL } from '~/endpoints/openai/initialize';
import { isStoredEndpoint, isStoredAzureGroup } from '~/endpoints/address';
import { getProviderConfig } from '~/endpoints/config/providers';
import { asRecord, isDestinationOption } from '~/app/rebinding';
import { isUserProvided } from '~/utils/common';

const CREDENTIAL = /(?:(?:api|access)_?key(?:_?id)?|token|secret|password|authorization)$/i;

/** The credentials `summarization.parameters` holds, as written, by location. */
function getCredentials(value: unknown, at: readonly string[] = []): [string, string][] {
  if (typeof value !== 'string') {
    return Object.entries(asRecord(value) ?? {}).flatMap(([key, item]) =>
      getCredentials(item, [...at, key]),
    );
  }
  const key = at[at.length - 1] ?? '';
  const isCredential =
    CREDENTIAL.test(key) ||
    at.some((part) => /headers$/i.test(part)) ||
    (value.includes('${') && !isDestinationOption(key));
  return isCredential && value.trim() !== '' ? [[at.join('.'), value]] : [];
}

/** Who decides where an endpoint's client sends its requests. An unknown one is not trusted. */
function getAddressOwner(
  appConfig: AppConfig,
  endpoint: string,
  model = '',
): 'operator' | 'stored' | 'user' {
  const { azureOpenAI, google } = appConfig.endpoints ?? {};
  let custom: Partial<TEndpoint> | undefined;
  try {
    custom = getProviderConfig({ provider: endpoint, appConfig }).customEndpointConfig;
  } catch {
    return 'user';
  }
  const name = azureOpenAI?.modelGroupMap?.[model]?.group ?? '';
  const group = endpoint === EModelEndpoint.azureOpenAI && azureOpenAI?.groupMap?.[name];
  const baseURL = custom ? extractEnvVariable(custom.baseURL ?? '') : getBuiltInBaseURL(endpoint);
  let isStored = false;
  if (group) {
    isStored = isStoredAzureGroup(appConfig, name, group);
  } else if (
    isUserProvided(baseURL) ||
    (endpoint === EModelEndpoint.azureOpenAI && !isTrustedAzureEnvURL(baseURL))
  ) {
    return 'user';
  } else if (custom) {
    isStored = isStoredEndpoint(appConfig, custom);
  } else if (endpoint === EModelEndpoint.google || endpoint === Providers.VERTEXAI) {
    isStored = (google?.baseURL ?? '') !== (appConfig.config?.endpoints?.google?.baseURL ?? '');
  }
  return isStored ? 'stored' : 'operator';
}

/**
 * The setting of `summarization.parameters` that keeps a summary from the client of `endpoint`, with
 * its variables as written: a credential there is sent only to an address the operator set. One a
 * stored document holds may also go to the stored endpoint it names, which the merge compared.
 */
export function getWithheldCredential({
  model,
  endpoint,
  isNamed,
  appConfig,
  parameters,
}: {
  model?: string;
  endpoint: string;
  /** Whether `summarization.provider` names the endpoint, rather than taking over its client. */
  isNamed: boolean;
  appConfig: AppConfig | undefined;
  parameters: SummarizationConfig['parameters'];
}): string | undefined {
  const credentials = getCredentials(parameters);
  if (!appConfig || credentials.length === 0) {
    return undefined;
  }
  const owner = getAddressOwner(appConfig, endpoint, model);
  if (owner === 'operator') {
    return undefined;
  }
  const configured = new Map(getCredentials(appConfig.config?.summarization?.parameters));
  const withheld = credentials.find(
    ([at, value]) => owner === 'user' || !isNamed || configured.get(at) === value,
  );
  if (!withheld) {
    return undefined;
  }
  const names = withheld[1].match(/\$\{[^}]+\}/g);
  return `"summarization.parameters.${withheld[0]}"${names ? ` (${names.join(', ')})` : ''}`;
}
