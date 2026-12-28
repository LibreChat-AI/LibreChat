import type { TokenMethods, IUser } from '@librechat/data-schemas';
import type { GraphTokenResolver } from '~/utils/graph';
import type { ParsedServerConfig } from '~/mcp/types';
import type { StoredAuthorization } from './tokens';
import { getMissingCustomUserVars, isUserSourced } from '~/mcp/utils';
import { getServerCustomUserVars } from '~/mcp/auth';
import { isMCPDomainAllowed } from '~/auth/domain';
import { findGraphTokens } from '~/utils/graph';
import { processMCPEnv } from '~/utils/env';
import { MCPOAuthHandler } from './handler';
import { MCPTokenStorage } from './tokens';

interface Allowlists {
  allowedDomains?: string[] | null;
  allowedAddresses?: string[] | null;
}

type UserVars = Record<string, Record<string, string>>;

export interface DurableAuthorizationDeps {
  findToken: TokenMethods['findToken'];
  graphTokenResolver: GraphTokenResolver;
  resolveAllowlists: (scope: { userId: string; role?: string }) => Promise<Allowlists>;
}

/** What the caller has loaded already, or loads once for several servers. */
export interface DurableAuthorizationContext {
  user?: IUser;
  userMCPAuthMap?: UserVars;
  loadUserMCPAuthMap?: () => Promise<UserVars | undefined>;
  loadMCPAllowlists?: () => Promise<Allowlists>;
}

/** Only what a stored sign-in is bound to. Nothing is sent, so the rest needs no token. */
function toBinding(config: ParsedServerConfig): ParsedServerConfig {
  const binding = { ...config };
  if ('args' in binding) {
    binding.args = [];
  }
  if ('env' in binding) {
    delete binding.env;
  }
  if ('headers' in binding) {
    delete binding.headers;
  }
  delete binding.oauth_headers;
  return binding;
}

/**
 * What is stored of the person's sign-in for this server, on whichever replica it was made.
 * Undefined as long as there is no Graph token to find out with, which says nothing about it.
 */
export async function readDurableMCPAuthorization(
  userId: string,
  serverName: string,
  config: ParsedServerConfig,
  context: DurableAuthorizationContext,
  deps: DurableAuthorizationDeps,
): Promise<StoredAuthorization | undefined> {
  const { user } = context;
  const saved = context.userMCPAuthMap ?? (await context.loadUserMCPAuthMap?.());
  const customUserVars = getServerCustomUserVars(saved, serverName);
  if (getMissingCustomUserVars(config, customUserVars).length > 0) {
    return { authorized: false, signInEnded: false };
  }

  const dbSourced = isUserSourced(config);
  const binding = toBinding(config);
  const options = dbSourced
    ? binding
    : await findGraphTokens(binding, { user, graphTokenResolver: deps.graphTokenResolver });
  if (!options) {
    return undefined;
  }

  const runtime = processMCPEnv({ user, options, dbSourced, customUserVars });
  const url = 'url' in runtime ? runtime.url : undefined;
  const { allowedDomains, allowedAddresses } = await (context.loadMCPAllowlists?.() ??
    deps.resolveAllowlists({ userId, role: user?.role }));
  if (url && !(await isMCPDomainAllowed(runtime, allowedDomains, allowedAddresses))) {
    return { authorized: false, signInEnded: false };
  }
  return MCPTokenStorage.hasStoredAuthorization({
    userId,
    serverName,
    findToken: deps.findToken,
    validateClientBinding: (clientInfo, storedMetadata) =>
      MCPOAuthHandler.assertStoredClientBinding(
        serverName,
        url,
        clientInfo,
        storedMetadata,
        runtime.oauth,
      ),
  });
}

/** Whether the person holds a usable stored sign-in for this server. Undefined if unknown. */
export async function hasDurableMCPAuthorization(
  ...args: Parameters<typeof readDurableMCPAuthorization>
): Promise<boolean | undefined> {
  return (await readDurableMCPAuthorization(...args))?.authorized;
}
