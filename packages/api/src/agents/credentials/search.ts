import { Tools } from 'librechat-data-provider';
import { logger } from '@librechat/data-schemas';
import type { TCustomConfig } from 'librechat-data-provider';
import type { WebSearchSSRFAgents } from '~/web/agent';
import type { WebSearchAuthResult } from '~/web/web';
import type { ToolCredentials } from './resolve';
import { resolveWebSearchSSRFAgents } from '~/web/agent';

interface SearchCallbacks {
  onSearchResults?: (...args: unknown[]) => void;
  onGetHighlights?: (...args: unknown[]) => void;
}

export interface WebSearchLoaderParams<T> {
  credentials: ToolCredentials;
  config: TCustomConfig['webSearch'];
  callbacks?: SearchCallbacks;
  /** Finds the keys for an agent that has no choice for web search. */
  loadDefault: () => Promise<WebSearchAuthResult>;
  createTool: (
    params: WebSearchAuthResult['authResult'] & WebSearchSSRFAgents & SearchCallbacks,
  ) => T;
}

/**
 * Makes the factory of the web search tool with the keys that the agent chose, or with those that
 * `loadDefault` finds where it has no choice. Returns `null` where the latter are incomplete.
 */
export async function createWebSearchLoader<T>({
  credentials,
  config,
  callbacks,
  loadDefault,
  createTool,
}: WebSearchLoaderParams<T>): Promise<(() => Promise<T>) | null> {
  const build = ({ authResult }: WebSearchAuthResult): (() => Promise<T>) => {
    const agents = resolveWebSearchSSRFAgents(authResult, config?.allowedAddresses);
    return async () =>
      createTool({
        ...authResult,
        ...agents,
        onSearchResults: credentials.redactArguments(Tools.web_search, callbacks?.onSearchResults),
        onGetHighlights: credentials.redactArguments(Tools.web_search, callbacks?.onGetHighlights),
      });
  };
  if (credentials.has(Tools.web_search)) {
    return async () => build(await credentials.webSearch(config))();
  }
  const result = await loadDefault();
  if (result.authenticated) return build(result);
  logger.warn('[webSearch] Skipping web search because authentication is incomplete.');
  return null;
}
