import { Providers } from '@librechat/agents';
import { EModelEndpoint, extractEnvVariable } from 'librechat-data-provider';
import type { SummarizationConfig, TEndpoint } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import { getBuiltInBaseURL, isTrustedAzureEnvURL } from '~/endpoints/openai/initialize';
import { isStoredEndpoint, isStoredAzureGroup } from '~/endpoints/address';
import { getProviderConfig } from '~/endpoints/config/providers';
import { getSummaryCredentials } from '~/app/rebinding';
import { isUserProvided } from '~/utils/common';

/** The credentials in `summarization.parameters`, each with its location as text. */
function getCredentials(parameters: unknown): [string, string][] {
  return getSummaryCredentials(parameters).map(({ at, value }) => [at.join('.'), value]);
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
 * stored document holds may also go to the stored endpoint it names: the merge drops it once that
 * endpoint has another address than it was entered for (`createSecretRebindingGuard`).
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

/**
 * Whether a summary would take a credential of the operator to an address a stored document set in
 * `summarization.parameters`: the endpoint's key, when none was entered with that address, or one
 * librechat.yaml holds.
 */
export function sendsOperatorCredential(
  appConfig: AppConfig,
  parameters: SummarizationConfig['parameters'],
): boolean {
  const credentials = getCredentials(parameters);
  const configured = new Map(getCredentials(appConfig.config?.summarization?.parameters));
  return (
    !credentials.some(([at]) => at === 'apiKey') ||
    credentials.some(([at, value]) => configured.get(at) === value)
  );
}
