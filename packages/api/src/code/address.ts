import { EModelEndpoint } from 'librechat-data-provider';
import type { TCustomConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { CodeEnvironmentConfig } from '~/agents/execution';
import { isStoredAddressBlocked, warnOnce } from '~/endpoints/address';
import { isCodeApiJwtAuthEnabled } from '~/auth/codeapi';
import { normalizeCodeBaseURL } from './url';

/** Whether librechat.yaml itself has a code environment with this address. */
export function isConfiguredCodeAddress(
  yaml: Partial<TCustomConfig> | null | undefined,
  baseURL: string,
): boolean {
  const address = normalizeCodeBaseURL(baseURL);
  const environments = yaml?.endpoints?.[EModelEndpoint.agents]?.statefulCodeSessions?.environments;
  return (
    address != null &&
    environments?.some((entry) => normalizeCodeBaseURL(entry.baseURL) === address) === true
  );
}

async function isRefused(
  appConfig: AppConfig,
  { id, baseURL }: CodeEnvironmentConfig,
): Promise<boolean> {
  if (isConfiguredCodeAddress(appConfig.config, baseURL)) {
    return false;
  }
  const name = `statefulCodeSessions/${id}`;
  if (!isCodeApiJwtAuthEnabled()) {
    return await isStoredAddressBlocked(name, baseURL, appConfig.endpoints?.allowedAddresses);
  }
  warnOnce(
    `[endpoints] ${JSON.stringify(name)} is not available: it was saved in the admin panel, and no code environment in librechat.yaml has its address. If it is intended, add this environment to endpoints.agents.statefulCodeSessions.environments in librechat.yaml.`,
  );
  return true;
}

/**
 * The config with every code environment marked whose address a stored document set and may not be
 * used. With Code API tokens on, requests carry a token for the user, so librechat.yaml must have
 * an environment with the same address; without them the address must be public or exempted, like
 * a model endpoint's. The mark is written here for every entry, whatever the document says, and
 * `getCodeExecutionBaseUrl` refuses a marked one. An entry is kept, not dropped, so that its
 * agents fail with a reason instead of running somewhere else.
 */
export async function markRefusedCodeEnvironments(appConfig: AppConfig): Promise<AppConfig> {
  const agents = appConfig.endpoints?.[EModelEndpoint.agents];
  const sessions = agents?.statefulCodeSessions;
  const environments: readonly CodeEnvironmentConfig[] = sessions?.environments ?? [];
  if (agents == null || sessions == null || environments.length === 0) {
    return appConfig;
  }
  const refusals = await Promise.all(environments.map((entry) => isRefused(appConfig, entry)));
  if (!refusals.includes(true) && environments.every((entry) => entry.refused == null)) {
    return appConfig;
  }
  const marked = environments.map((entry, index) => ({ ...entry, refused: refusals[index] }));
  return {
    ...appConfig,
    endpoints: {
      ...appConfig.endpoints,
      [EModelEndpoint.agents]: {
        ...agents,
        statefulCodeSessions: { ...sessions, environments: marked },
      },
    },
  };
}
