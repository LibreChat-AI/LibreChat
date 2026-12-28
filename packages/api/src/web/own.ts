import { extractVariableName } from 'librechat-data-provider';
import {
  webSearchAuth,
  webSearchKeys,
  webSearchUrlApiKeys,
  webSearchSelectionFields,
} from '@librechat/data-schemas';
import type { TWebSearchCategories, TWebSearchKeys } from '@librechat/data-schemas';
import type { AgentSecretField, TCustomConfig } from 'librechat-data-provider';
import type { WebSearchAuthResult, WebSearchEnv } from './web';
import { USER_PROVIDED_OPT_IN_URL_KEYS, isUserProvidedEnabled, loadWebSearchAuth } from './web';

type WebSearchConfig = TCustomConfig['webSearch'];

/** Names that no deployment sets, so a value found under one is never taken for the deployment's. */
const OWN_PREFIX = 'LIBRECHAT_OWN_';

/** The three choices of service, by the setting that lets the deployment make them. */
const getSelections = () =>
  [
    { name: 'searchProvider', field: webSearchSelectionFields.selectedProvider },
    { name: 'scraperProvider', field: webSearchSelectionFields.selectedScraper },
    { name: 'rerankerType', field: webSearchSelectionFields.selectedReranker },
  ] as const;

const isApiKey = (key: TWebSearchKeys): boolean => key.endsWith('ApiKey');

/** A setting that is neither a key nor an address, such as the version of a service's API. */
const isOption = (key: TWebSearchKeys): boolean => !isApiKey(key) && !webSearchUrlApiKeys.has(key);

/** A Tavily address is only taken from someone else where the operator asks people for one. */
function getOpenVariable(
  key: TWebSearchKeys,
  config: WebSearchConfig,
  env: WebSearchEnv,
): string | undefined {
  const variable = extractVariableName(config?.[key] ?? '');
  return variable != null && isUserProvidedEnabled(variable, env) ? variable : undefined;
}

/** The keys that the services the deployment allows can use, by category. */
function getUsableKeys(config: WebSearchConfig): Set<string> {
  const pinned: Record<TWebSearchCategories, string | undefined> = {
    providers: config?.searchProvider,
    scrapers: config?.scraperProvider,
    rerankers: config?.rerankerType,
  };
  const categories: Array<[string | undefined, Record<string, Record<string, 0 | 1>>]> = [
    [pinned.providers, webSearchAuth.providers],
    [pinned.scrapers, webSearchAuth.scrapers],
    [pinned.rerankers, webSearchAuth.rerankers],
  ];
  return new Set(
    categories.flatMap(([service, services]) =>
      Object.entries(services)
        .filter(([name]) => service == null || service === name)
        .flatMap(([, keys]) => Object.keys(keys)),
    ),
  );
}

/** What a secret can fill for web search. The services are chosen by the keys that are there. */
export function getOwnWebSearchFields(
  config: WebSearchConfig,
  env: WebSearchEnv,
): AgentSecretField[] {
  const usable = getUsableKeys(config);
  const keys = webSearchKeys.filter(
    (key) =>
      usable.has(key) &&
      (isApiKey(key) ||
        (webSearchUrlApiKeys.has(key) &&
          (!USER_PROVIDED_OPT_IN_URL_KEYS.has(key) || getOpenVariable(key, config, env) != null))),
  );
  return keys.map((name) => ({ name, required: false, sensitive: isApiKey(name) }));
}

/**
 * Resolves web search from the values of an agent alone, by their name in the `webSearch` settings.
 * The deployment's keys and addresses are left out, while its choice of services and its options
 * stay. Every address found counts as supplied by someone else, so it passes the same checks as
 * one that a person saved.
 */
export async function loadOwnWebSearchAuth({
  values,
  userId,
  config,
  env,
}: {
  values: Readonly<Record<string, string>>;
  userId: string;
  config: WebSearchConfig;
  env: WebSearchEnv;
}): Promise<WebSearchAuthResult> {
  const readers = new Map<string, () => Promise<string | null>>();
  const read = (name: string) => async () => values[name] ?? null;

  const scoped: WebSearchConfig = Object.assign({}, config);
  for (const key of webSearchKeys) {
    if (isOption(key)) {
      const name = extractVariableName(config?.[key] ?? '');
      if (name != null) readers.set(name, async () => env[name] ?? null);
      continue;
    }
    const isOptIn = USER_PROVIDED_OPT_IN_URL_KEYS.has(key);
    const variable = isOptIn ? getOpenVariable(key, config, env) : undefined;
    delete scoped[key];
    if (variable == null && isOptIn) continue;
    const field = variable ?? `${OWN_PREFIX}${key}`;
    scoped[key] = `\${${field}}`;
    readers.set(field, read(key));
  }
  for (const { name, field } of getSelections()) {
    readers.set(field, read(name));
  }

  const result = await loadWebSearchAuth({
    userId,
    webSearchConfig: scoped,
    env,
    loadAuthValues: async ({ authFields, optional }) => {
      const found = await Promise.all(
        authFields.map(async (field) => [field, await readers.get(field)?.()] as const),
      );
      const present: Record<string, string> = {};
      for (const [field, value] of found) {
        if (value) {
          present[field] = value;
        } else if (!optional?.has(field)) {
          throw Object.assign(new Error(`${field} is not saved`), {
            code: 'PLUGIN_AUTH_NOT_FOUND',
          });
        }
      }
      return present;
    },
  });
  /** The search library reads the deployment's key for each one it is not given. */
  for (const key of webSearchKeys) {
    if (isApiKey(key)) result.authResult[key] ??= '';
  }
  return result;
}
