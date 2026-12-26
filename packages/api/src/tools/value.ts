import { logger } from '@librechat/data-schemas';
import type { AllMethods } from '@librechat/data-schemas';
import { decryptCredential } from '~/crypto/credentials';
import { getRunSecrets } from '~/agents/host/context';

export const PLUGIN_AUTH_NOT_FOUND = 'PLUGIN_AUTH_NOT_FOUND';

/** Expected where a person has saved nothing for a tool's field. */
export class ToolValueNotFoundError extends Error {
  readonly code: string = PLUGIN_AUTH_NOT_FOUND;
  constructor(userId: string, field: string, plugin?: string) {
    const place = plugin ? ` for plugin ${plugin}` : '';
    super(`No plugin auth ${field} found for user ${userId}${place}`);
    this.name = 'ToolValueNotFoundError';
  }
}

export type ToolValueReader = (
  userId: string,
  field: string,
  /** Without it, a value that is missing or cannot be read is `null`. */
  throwError?: boolean,
  plugin?: string,
) => Promise<string | null>;

/** Reads what a person saved for a tool, such as an API key. The web process does so for a run. */
export function createToolValueReader({
  findOnePluginAuth,
}: Pick<AllMethods, 'findOnePluginAuth'>): ToolValueReader {
  async function read(userId: string, field: string, plugin?: string): Promise<string> {
    const secrets = getRunSecrets();
    if (secrets) {
      const value = await secrets.value({ field, plugin });
      if (value != null) return value;
      throw new ToolValueNotFoundError(userId, field, plugin);
    }
    const query = { userId, authField: field, ...(plugin && { pluginKey: plugin }) };
    const stored = await findOnePluginAuth(query);
    if (!stored) throw new ToolValueNotFoundError(userId, field, plugin);
    return decryptCredential(stored.value);
  }

  return async (userId, field, throwError = true, plugin) => {
    try {
      return await read(userId, field, plugin);
    } catch (error) {
      if (!throwError) return null;
      if (!(error instanceof ToolValueNotFoundError)) {
        logger.error('[getUserPluginAuthValue]', error);
      }
      throw error;
    }
  };
}
