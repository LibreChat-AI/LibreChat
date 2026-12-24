import { exhibitsConfigSchema, resolveMCPAppOperationLimits } from 'librechat-data-provider';
import type { AllMethods, AppConfig, IUser } from '@librechat/data-schemas';
import type { TExhibitsConfig } from 'librechat-data-provider';
import type { MCPAppsControllerDependencies } from '~/mcp/apps/controller';
import type { OboTokenResolver, OboTrustChecker } from '~/mcp/oauth/obo';
import type { MCPDirectContext, MCPDirectServer } from '~/mcp/apps';
import type { ParsedServerConfig } from '~/mcp/types';
import type { MCPManager } from '~/mcp/MCPManager';
import type { ArtifactCaller } from '../service';
import type { ServerOwner } from './rules';
import {
  getOpenIDCredential,
  getMissingCustomUserVars,
  requiresUserScopedConnection,
} from '~/mcp/utils';
import { getExchangedScopes, limitExchanges } from '~/mcp/oauth/exchange';
import { getServerCustomUserVars, getUserMCPAuthMap } from '~/mcp/auth';
import { resolveEffectiveAppServerConfig } from '~/mcp/apps';
import { settingsOf } from '../service';
import { ownerOf } from './rules';

export type LiveSettings = TExhibitsConfig['live'];

/** A server of an earlier release may have left a configuration without this in the cache. */
export const liveSettingsOf = (caller: ArtifactCaller): LiveSettings =>
  exhibitsConfigSchema.shape.live.parse(settingsOf(caller).live);

/** What belongs to one request of a signed-in person and cannot be made again without it. */
export interface LiveSession extends ArtifactCaller {
  person: IUser & { id: string };
  connect: Pick<
    MCPDirectContext,
    'upstreamTokenProvider' | 'onOAuthCredentialsChanging' | 'turnUsage'
  >;
}

/** A server that this person has, before anything has connected to it. */
export interface LiveServer {
  name: string;
  owner: ServerOwner;
  /** Who made it, if a user did. */
  authorId?: string;
  isShared: boolean;
  /** It is given the token of the person's sign-in, or one that is made from it. */
  getsSignIn: boolean;
  /** One that is made from it, so using the server can ask the identity provider. */
  isExchanged: boolean;
  /**
   * Change when another server takes its place, or its configuration changes. The first is stored
   * with a consent, and a stored one may be any of them.
   */
  identities: readonly string[];
  /** Tells servers of one name apart where calls are counted. */
  id: string;
  use: <T>(work: (server: MCPDirectServer) => Promise<T>, signal: AbortSignal) => Promise<T>;
}

export type LiveServerState =
  | { ok: true; server: LiveServer }
  /** The owner is known when the person has the server and only cannot use it yet. */
  | { ok: false; code: 'not_allowed' | 'needs_connection' | 'failed'; owner?: ServerOwner };

export type OpenLiveServers = (
  session: LiveSession,
  names: readonly string[],
) => Promise<Map<string, LiveServerState>>;

export interface LiveServerDeps
  extends Pick<
    MCPAppsControllerDependencies,
    'getServerConfig' | 'isAppServerConfig' | 'getFlowManager' | 'tokenMethods'
  > {
  ensureConfigServers: (
    config: NonNullable<AppConfig['mcpConfig']>,
  ) => Promise<Record<string, ParsedServerConfig>>;
  db: Pick<AllMethods, 'findPluginAuthsByKeys' | 'isOnlyMCPServerKeeper'>;
  getManager: () => Pick<MCPManager, 'withServer' | 'identifyServer' | 'isDirectServer'>;
  /** Without it, servers that need a token made from the sign-in are not available to pages. */
  oboTokenResolver?: OboTokenResolver;
  oboTrustChecker?: OboTrustChecker;
}

const REFUSED: LiveServerState = { ok: false, code: 'not_allowed' };

/**
 * Finds the servers of a page as this person has them now. What one of them needs is read once for
 * all calls to it, and nothing is read from the request but who is asking.
 */
export function createLiveServers(deps: LiveServerDeps): OpenLiveServers {
  const { oboTrustChecker } = deps;
  /** A page asks again by itself, unlike a person in a chat. */
  const limitedTo = deps.oboTokenResolver && limitExchanges(deps.oboTokenResolver);
  return async (session, names) => {
    const { person, config, connect } = session;
    const oboTokenResolver = limitedTo?.(liveSettingsOf(session).mcp.exchangeRetrySeconds);
    const mcpConfig = config.mcpConfig ?? {};
    const { allowedDomains, allowedAddresses } = config.mcpSettings ?? {};
    const broken = new Map<string, ParsedServerConfig>();
    const [values, targets] = await Promise.all([
      getUserMCPAuthMap({
        userId: person.id,
        servers: [...names],
        findPluginAuthsByKeys: deps.db.findPluginAuthsByKeys,
        throwOnError: true,
      }),
      Promise.all(
        names.map((serverName) =>
          resolveEffectiveAppServerConfig({
            serverName,
            user: person,
            mcpConfig,
            ensureConfigServers: deps.ensureConfigServers,
            getServerConfig: deps.getServerConfig,
            /** Trying it again would hold up the calls to all other servers of the page. */
            recoverServerConfig: async (name, found) => void broken.set(name, found),
            isAppServerConfig: deps.isAppServerConfig,
          }),
        ),
      ),
    ]);

    const open = async (name: string, index: number): Promise<LiveServerState> => {
      const failed = broken.get(name);
      if (failed) {
        const owner = await ownerOf(failed, person.id, deps.db.isOnlyMCPServerKeeper);
        return { ok: false, code: 'failed', owner };
      }
      const connectionTarget = targets[index];
      const manager = deps.getManager();
      if (!connectionTarget || !manager.isDirectServer(connectionTarget)) {
        return REFUSED;
      }
      const { serverConfig } = connectionTarget;
      const owner = await ownerOf(serverConfig, person.id, deps.db.isOnlyMCPServerKeeper);
      const isExchanged = getExchangedScopes(serverConfig) !== undefined;
      if (isExchanged && (owner !== 'deployment' || !oboTokenResolver)) {
        return REFUSED;
      }
      const customUserVars = getServerCustomUserVars(values, name);
      if (getMissingCustomUserVars(serverConfig, customUserVars).length > 0) {
        return { ok: false, code: 'needs_connection', owner };
      }
      const target = { serverName: name, user: person, connectionTarget, customUserVars };
      const identities = manager.identifyServer(target);
      if (!identities) {
        return REFUSED;
      }
      const context: Omit<MCPDirectContext, 'signal'> = {
        ...target,
        ...connect,
        oboTokenResolver,
        oboTrustChecker,
        flowManager: deps.getFlowManager(),
        tokenMethods: deps.tokenMethods,
        allowlists: { allowedDomains, allowedAddresses, useSSRFProtection: true },
        operationLimits: resolveMCPAppOperationLimits(config.mcpAppSandbox?.operationLimits),
      };
      return {
        ok: true,
        server: {
          name,
          owner,
          identities,
          id: serverConfig.dbId ?? `config:${name}`,
          ...(owner !== 'deployment' && serverConfig.author && { authorId: serverConfig.author }),
          isShared: owner !== 'viewer' && !requiresUserScopedConnection(serverConfig),
          isExchanged,
          getsSignIn: isExchanged || getOpenIDCredential(serverConfig) !== undefined,
          use: (work, signal) => manager.withServer({ ...context, signal }, work),
        },
      };
    };
    const states = await Promise.all(names.map(open));
    return new Map(names.map((name, index) => [name, states[index]]));
  };
}
