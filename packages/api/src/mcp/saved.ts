import { logger } from '@librechat/data-schemas';
import { Constants } from 'librechat-data-provider';
import type { PluginAuthMethods, TokenMethods } from '@librechat/data-schemas';
import type { MCPAuthValuesResponse } from 'librechat-data-provider';
import type { ParsedServerConfig } from './types';
import { decryptCredential } from '~/crypto/credentials';
import { isUserVarSet } from './optional';

type SavedConfig = Pick<ParsedServerConfig, 'customUserVars' | 'requiresOAuth' | 'oauth'>;

/** Whether the user has a sign-in stored for the server, also one that has expired. */
async function hasSignIn(
  userId: string,
  serverName: string,
  config: SavedConfig,
  findToken: TokenMethods['findToken'],
): Promise<boolean> {
  if (config.requiresOAuth === false && config.oauth == null) {
    return false;
  }
  const identifier = `mcp:${serverName}`;
  const tokens = await Promise.all([
    findToken({ userId, type: 'mcp_oauth', identifier }),
    findToken({ userId, type: 'mcp_oauth_refresh', identifier: `${identifier}:refresh` }),
  ]);
  return tokens.some((token) => token != null);
}

/**
 * What one user has stored for a server: which of its declared variables are set, whether there is
 * a sign-in, and the value of each variable marked `sensitive: false`. A variable without that mark
 * is a secret, so its value never leaves the server. Throws when the store cannot be read, so an
 * outage is not mistaken for unset values. A value that no longer decrypts counts as unset, which
 * lets the user replace it.
 */
export async function getSavedUserVars({
  userId,
  serverName,
  config,
  findToken,
  findPluginAuthsByKeys,
}: {
  userId: string;
  serverName: string;
  config: SavedConfig;
  findToken: TokenMethods['findToken'];
  findPluginAuthsByKeys: PluginAuthMethods['findPluginAuthsByKeys'];
}): Promise<Required<Pick<MCPAuthValuesResponse, 'authValueFlags' | 'authValues' | 'signedIn'>>> {
  const { customUserVars } = config;
  const fields =
    customUserVars && typeof customUserVars === 'object' ? Object.entries(customUserVars) : [];
  const [auths, signedIn] = await Promise.all([
    fields.length > 0
      ? findPluginAuthsByKeys({ userId, pluginKeys: [`${Constants.mcp_prefix}${serverName}`] })
      : [],
    hasSignIn(userId, serverName, config, findToken),
  ]);
  const stored = new Map(auths.map((auth) => [auth.authField, auth.value]));
  const authValueFlags: Record<string, boolean> = {};
  const authValues: Record<string, string> = {};
  await Promise.all(
    fields.map(async ([name, field]) => {
      authValueFlags[name] = false;
      const encrypted = stored.get(name);
      if (!encrypted) {
        return;
      }
      try {
        const value = await decryptCredential(encrypted);
        authValueFlags[name] = isUserVarSet(value);
        if (field?.sensitive === false && authValueFlags[name]) {
          authValues[name] = value;
        }
      } catch {
        logger.error(`[MCP][${serverName}] The value saved for ${name} could not be decrypted`);
      }
    }),
  );
  return { authValueFlags, authValues, signedIn };
}
