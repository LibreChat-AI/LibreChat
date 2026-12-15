import { isDeepStrictEqual } from 'util';
import { logger } from '@librechat/data-schemas';
import {
  Constants,
  ResourceType,
  PrincipalType,
  AccessRoleIds,
  ListingErrorCodes,
  MCP_TOOLS_CEILING,
  getMarketplaceConfig,
  normalizeServerName,
} from 'librechat-data-provider';
import type { MCPOptions, TMarketplaceConfigInput } from 'librechat-data-provider';
import type { PluginAuthMethods } from '@librechat/data-schemas';
import type { MCPOAuthTeardownOptions, OAuthAclSubject } from '~/mcp/oauth/cleanup';
import type { AddServerResult, ParsedServerConfig } from '~/mcp/types';
import type { ApprovalCommit, ApprovedListing } from './approval';
import type { TakedownStepHandler } from './moderation/jobs';
import type { MCPServerPayload } from './kinds/mcpServer';
import type { DistributedLock } from '~/cache/lock';
import { diffApiKeyBinding, getChangedOAuthSecretBindingFields } from '~/mcp/registry/binding';
import { isMCPDomainNotAllowedError, MCPCommittedWriteError } from '~/mcp/errors';
import { cleanupDeletedMCPServerOAuthUsers } from '~/mcp/oauth/cleanup';
import { getServerCustomUserVars, getUserMCPAuthMap } from '~/mcp/auth';
import { getMissingCustomUserVars, isToolAllowed } from '~/mcp/utils';
import { inspectedCapabilities } from './kinds/mcpServer';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createDistributedLock } from '~/cache/lock';

/** Anything that prints as an id, so a driver id type fits without being named here. */
interface Ref {
  toString(): string;
}

/** The listing fields the MCP flow reads. */
export interface ListingMCPRow {
  kind: string;
  state: string;
  ownerId: Ref;
  materializedId?: Ref | null;
  materializedVersion?: number | null;
  latestVersion?: number | null;
  latestVersionId?: Ref | null;
}

/** The marketplace-owned server fields the MCP flow reads. */
export interface ListingMCPServerRow {
  _id: Ref;
  serverName: string;
  config?: { apiKey?: unknown; oauth?: unknown; requiresOAuth?: boolean; [key: string]: unknown };
}

/** The database methods the MCP flow calls, with plain values; the data-schemas methods object satisfies it. */
export interface ListingMCPDb {
  getListing: (id: string, options?: { primary?: boolean }) => Promise<ListingMCPRow | null>;
  getListingVersion: (
    listingId: string,
    versionId: string,
    options?: { primary?: boolean },
  ) => Promise<{
    version: number;
    payload: unknown;
    capabilities?: string[];
    /** The tools recorded when the version's approval was applied. */
    approvedTools?: string[] | null;
  } | null>;
  setListingMaterialized: (listingId: string, serverId: string) => Promise<void>;
  setListingMaterializedVersion: (listingId: string, version: number) => Promise<void>;
  setListingVersionTools: (versionId: string, tools: string[]) => Promise<void>;
  /** Adds capability strings to a version, keeping the ones it has. */
  addListingVersionCapabilities: (versionId: string, capabilities: string[]) => Promise<void>;
  findMCPServerByObjectId: (id: string) => Promise<ListingMCPServerRow | null>;
  findMCPServerByListingId: (
    listingId: string,
    options?: { primary?: boolean },
  ) => Promise<ListingMCPServerRow | null>;
  findMCPServerViewerEntries: (serverId: string) => Promise<OAuthAclSubject[]>;
  findMCPServerViewerUserIds: (entries: OAuthAclSubject[]) => Promise<string[]>;
  findMCPServerOAuthTokenUserIds: (serverName: string) => Promise<string[]>;
  /** The keyed lookup the shared auth-map reader takes. */
  findPluginAuthsByKeys: PluginAuthMethods['findPluginAuthsByKeys'];
  getUserPrincipals: (params: { userId: string }) => Promise<OAuthAclSubject[]>;
  /** Removes a user's stored variables (keys) for one plugin key. */
  deletePluginAuth: (params: {
    userId: string;
    pluginKey: string;
    all: boolean;
  }) => Promise<unknown>;
  orphanListingInstalls: (listingId: string) => Promise<void>;
  /** Queues the job that applies the latest approved config, retried under the job policy. */
  enqueueListingMaterialize: (listingId: string) => Promise<void>;
}

/** The registry operations a marketplace server goes through, the same ones a user server does. */
export interface ListingMCPRegistry {
  addListingServer(
    config: MCPOptions,
    authorId: string,
    listingId: string,
    reservedServerNames?: Iterable<string>,
  ): Promise<AddServerResult>;
  inspectServerUpdate(
    serverName: string,
    config: MCPOptions,
    storageLocation: 'DB',
    userId?: string,
  ): Promise<ParsedServerConfig>;
  commitDBServerUpdate(
    serverName: string,
    parsedConfig: ParsedServerConfig,
    userId: string,
  ): Promise<unknown>;
  removeServer(serverName: string, storageLocation: 'DB', userId?: string): Promise<boolean>;
  invalidateServerAccess(serverName: string, userId: string): Promise<void>;
  resolveAllowlists(ctx?: {
    userId?: string;
  }): Promise<{ allowedDomains?: string[] | null; allowedAddresses?: string[] | null }>;
}

export interface ListingMCPDeps {
  db: ListingMCPDb;
  getRegistry: () => ListingMCPRegistry;
  /** Moves the shared tool-catalog fence, so every replica drops its connection on next use. */
  invalidateCachedTools: (options: { userId: string; serverName: string }) => Promise<unknown>;
  /** This process's connection manager; closing a user's connection is what server deletion does. */
  getMCPManager: () =>
    | { disconnectUserConnection: (userId: string, serverName: string) => Promise<unknown> }
    | null
    | undefined;
  grantPermission: (params: {
    principalType: string;
    principalId: string;
    resourceType: string;
    resourceId: string;
    accessRoleId: string;
    grantedBy: string;
  }) => Promise<unknown>;
  /** Resource-wide cleanup after a takedown's partial delete. */
  deleteAclEntries: (filter: Record<string, unknown>) => Promise<unknown>;
  /** Removes one user's grant; matches the stored ObjectId, which a raw string filter would not. */
  revokePermission: (params: {
    principalType: PrincipalType;
    principalId: string;
    resourceType: ResourceType;
    resourceId: string;
  }) => Promise<number>;
  /** Revokes and clears one user's stored OAuth credentials for a server, as server deletion does. */
  uninstallOAuthMCP?: (
    userId: string,
    pluginKey: string,
    appConfig: {
      mcpSettings?: { allowedDomains?: string[] | null; allowedAddresses?: string[] | null };
    },
    serverConfig?: MCPOptions,
    teardown?: MCPOAuthTeardownOptions,
  ) => Promise<void>;
  /**
   * The base app config: the MCP server names it defines are reserved, so a listing's server
   * never takes one, as a user server's create path reserves them.
   */
  getAppConfig?: () => Promise<
    | {
        mcpConfig?: Record<string, unknown> | null;
        /** `marketplace.mcp.lockMs` is read from here. */
        config?: { marketplace?: TMarketplaceConfigInput } | null;
      }
    | null
    | undefined
  >;
  /**
   * Whether the user holds a usable stored OAuth authorization for the server, given the
   * variables they supplied. Without it, a server that asks for OAuth reads as needing auth.
   */
  hasAuthorization?: (
    userId: string,
    serverName: string,
    config: MCPOptions,
    context: { userMCPAuthMap: Record<string, Record<string, string>> },
  ) => Promise<boolean>;
  /** Serializes server creation and repair per listing across replicas; in-process when omitted. */
  lock?: DistributedLock;
}

/** The tool names inspection found, as `ParsedServerConfig.tools` lists them. */
function toolNames(config: ParsedServerConfig): string[] {
  return (config.tools ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
}

/**
 * Pins a config to the tools its review approved: a tool the server starts advertising later is
 * neither listed nor callable, since every replica enforces `toolFilter` at fetch and call time.
 */
function pinTools(config: ParsedServerConfig, approved: string[]): ParsedServerConfig {
  /** An empty `include` allows every tool, so an approval without tools blocks them all. */
  const toolFilter: MCPOptions['toolFilter'] =
    approved.length > 0 ? { include: approved } : { exclude: [{ regex: '.*' }] };
  const allowed = (name: string) => isToolAllowed(name, toolFilter);
  const functions = config.toolFunctions;
  return {
    ...config,
    toolFilter,
    tools: toolNames(config).filter(allowed).join(', '),
    ...(functions && {
      toolFunctions: Object.fromEntries(
        Object.entries(functions).filter(([key, tool]) => {
          const at = key.lastIndexOf(Constants.mcp_delimiter);
          return allowed(tool.serverToolName ?? (at > 0 ? key.slice(0, at) : key));
        }),
      ),
    }),
  };
}

function notMaterialized(error: unknown): Error {
  const code = isMCPDomainNotAllowedError(error)
    ? ListingErrorCodes.HOST_UNRESOLVED
    : ListingErrorCodes.SERVER_UNAVAILABLE;
  return Object.assign(new Error('MCP server not materialized', { cause: error }), { code });
}

export interface ListingMCP {
  /**
   * `beforeApprove` for MCP listings: inspects the version (creating the server on a first
   * approval) and returns the step that moves the live server to it once the approval lands.
   */
  materialize(approved: ApprovedListing): Promise<ApprovalCommit | void>;
  /**
   * The server installs should use: when an earlier approval's commit failed, the latest
   * approved config is applied first, so a failed commit heals on next use. `behind` says that
   * repair failed and the server still runs an older approved config.
   */
  current(listingId: string): Promise<{
    id: string;
    serverName: string;
    requiresOAuth?: boolean;
    needsAuth?: boolean;
    behind?: boolean;
  } | null>;
  /** The server a listing materialized, by name, or null before its first approval. */
  serverFor(listingId: string): Promise<{
    id: string;
    serverName: string;
    requiresOAuth?: boolean;
    needsAuth?: boolean;
  } | null>;
  /** Whether this user still has to connect: the server asks for credentials they have not given. */
  needsAuth(listingId: string, userId: string): Promise<boolean>;
  /** Lets one installer use the server: a USER VIEW row only the marketplace writes. */
  grant(serverId: string, serverName: string, userId: string): Promise<void>;
  /** Removes that row on uninstall and drops the installer's live connection. */
  revoke(serverId: string, serverName: string, userId: string): Promise<void>;
  /** The takedown job's `mcpServer` step. */
  takedown: TakedownStepHandler;
  /**
   * The `materialize` job: applies the latest approved config after an approval's commit failed.
   * Throws while the server is still behind, so the job retries.
   */
  activate(listingId: string): Promise<void>;
}

/**
 * One marketplace-owned MCP server per listing. The first approval creates it from the approved
 * payload through the registry, so it is inspected, domain-checked, sanitized and encrypted like
 * any user server, and it gets no owner; later approvals update it through the registry's update
 * path, which invalidates the read caches on every replica.
 */
const configNeedsAuth = (
  config: { apiKey?: unknown; oauth?: unknown; requiresOAuth?: boolean } | undefined,
): boolean => config?.apiKey != null || config?.oauth != null || config?.requiresOAuth === true;

/** The most user ids a takedown checkpoints per group; later ones are found again by the OAuth token scan. */
const AUDIENCE_LIMIT = 5000;

/** How many users have their stored credentials reset at once. */
const CREDENTIAL_RESET_BATCH = 10;

interface Audience {
  serverName: string;
  viewers: string[];
  holders: string[];
  entries: OAuthAclSubject[];
  /** The server's stored config, kept so a retry after the removal still revokes at the provider. */
  config?: MCPOptions;
}

/** The stored config without secrets; marketplace servers carry none, so this is only defensive. */
function stripSecrets(config: unknown): MCPOptions | undefined {
  if (!config || typeof config !== 'object') {
    return undefined;
  }
  const copy = { ...(config as Record<string, unknown> & { oauth?: object; apiKey?: object }) };
  if (copy.oauth) {
    const { client_secret: _secret, ...oauth } = copy.oauth as Record<string, unknown>;
    copy.oauth = oauth;
  }
  if (copy.apiKey) {
    const { key: _key, ...apiKey } = copy.apiKey as Record<string, unknown>;
    copy.apiKey = apiKey;
  }
  return copy as MCPOptions;
}

/** The audience a takedown saved before it removed the server, or undefined without a valid one. */
function readAudience(cursor?: string): Audience | undefined {
  if (!cursor) {
    return undefined;
  }
  try {
    const value = JSON.parse(cursor) as Partial<Audience>;
    return typeof value.serverName === 'string' &&
      Array.isArray(value.viewers) &&
      Array.isArray(value.holders) &&
      Array.isArray(value.entries)
      ? (value as Audience)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The error a worker throws once its listing lock lapsed; the next use repairs the server. */
const lockLost = (): Error =>
  Object.assign(new Error('MCP server lock lost'), { code: ListingErrorCodes.SERVER_UNAVAILABLE });

export function createListingMCP(deps: ListingMCPDeps): ListingMCP {
  /** `primary` reads that gate a write come from the primary, never a lagging secondary. */
  async function find(listingId: string, primary = false) {
    const listing = await deps.db.getListing(listingId, primary ? { primary } : undefined);
    const server = listing?.materializedId
      ? await deps.db.findMCPServerByObjectId(listing.materializedId.toString())
      : /** A server created before its id was recorded on the listing is still the listing's. */
        await deps.db.findMCPServerByListingId(listingId, primary ? { primary } : undefined);
    if (server && !listing?.materializedId) {
      await deps.db.setListingMaterialized(listingId, server._id.toString());
    }
    return server
      ? {
          id: server._id.toString(),
          serverName: server.serverName,
          /** Set by inspection when the server asks for OAuth it did not declare. */
          requiresOAuth:
            (server.config as { requiresOAuth?: boolean } | undefined)?.requiresOAuth === true,
          /** Whether the materialized config asks the user for a key or a sign-in. */
          needsAuth: configNeedsAuth(server.config),
        }
      : null;
  }

  const serverFor = (listingId: string) => find(listingId);

  /**
   * Moves each user's access generation, drops their cached tools and closes their connection;
   * every step runs even when another fails. With `strict`, a failure is thrown after all ran,
   * so an uninstall keeps its row and can be retried; otherwise it is logged (with the server
   * gone, no replica can open it again).
   */
  async function fence(
    userIds: Iterable<string>,
    serverName: string,
    strict = false,
  ): Promise<void> {
    const results = await Promise.all(
      [...new Set(userIds)].map((userId) =>
        Promise.allSettled([
          deps.getRegistry().invalidateServerAccess(serverName, userId),
          deps.invalidateCachedTools({ userId, serverName }),
          deps.getMCPManager()?.disconnectUserConnection(userId, serverName),
        ]),
      ),
    );
    const failure = results
      .flat()
      .find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (!failure) {
      return;
    }
    logger.warn('[marketplace] MCP connection fence failed', getSafeErrorMetadata(failure.reason));
    if (strict) {
      throw failure.reason;
    }
  }

  const lock = deps.lock ?? createDistributedLock();

  /** Runs `work` holding the listing's server lock; a busy lock refuses with a retryable code. */
  async function locked<T>(
    listingId: string,
    work: (held: () => boolean) => Promise<T>,
  ): Promise<T> {
    const key = `marketplace:listing-mcp:${listingId}`;
    const app = await deps.getAppConfig?.();
    const ms = getMarketplaceConfig(app?.config?.marketplace).mcp.lockMs;
    const requested = Date.now();
    const token = await lock.acquire(key, ms);
    if (!token) {
      throw Object.assign(new Error('MCP server busy'), {
        code: ListingErrorCodes.SERVER_UNAVAILABLE,
      });
    }
    /** Inspection can take long: keep the lock alive until the work is done. */
    let lost = false;
    /** Until when a renewal confirmed the lock; a renewal still hanging past it cannot extend it. */
    let confirmed = requested + ms;
    const heartbeat = setInterval(
      () => {
        const started = Date.now();
        void lock
          .extend(key, token, ms)
          .then((extended) => {
            lost ||= extended === false;
            if (extended !== false) {
              confirmed = Math.max(confirmed, started + ms);
            }
          })
          .catch(() => {
            /** An unconfirmed renewal fails closed: another replica may hold the lock now. */
            lost = true;
          });
      },
      Math.floor(ms / 3),
    );
    heartbeat.unref?.();
    try {
      return await work(() => !lost && Date.now() <= confirmed);
    } finally {
      clearInterval(heartbeat);
      await lock.release(key, token).catch(() => false);
    }
  }

  /**
   * Drops the stored keys and OAuth tokens of everyone who uses the server, when the new config
   * sends credentials somewhere else than the old one did, so a credential never follows the
   * server to a new destination. Installers then read as needing auth until they connect again.
   * Idempotent, so it runs both before and after the config moves.
   */
  async function resetCredentials(
    serverName: string,
    userIds: string[],
    previous: MCPOptions | undefined,
    held: () => boolean,
  ): Promise<void> {
    const pluginKey = `${Constants.mcp_prefix}${serverName}`;
    const registry = deps.getRegistry();
    const users = [...new Set(userIds)];
    const failures: unknown[] = [];
    for (let offset = 0; offset < users.length; offset += CREDENTIAL_RESET_BATCH) {
      /** A long reset can outlast the lock: a lapsed worker stops before the next batch. */
      if (!held()) {
        throw lockLost();
      }
      const results = await Promise.allSettled(
        users.slice(offset, offset + CREDENTIAL_RESET_BATCH).map(async (userId) => {
          await deps.db.deletePluginAuth({ userId, pluginKey, all: true });
          if (deps.uninstallOAuthMCP) {
            const { allowedDomains, allowedAddresses } = await registry.resolveAllowlists({
              userId,
            });
            await deps.uninstallOAuthMCP(
              userId,
              pluginKey,
              { mcpSettings: { allowedDomains, allowedAddresses } },
              previous,
            );
          }
        }),
      );
      for (const result of results) {
        if (result.status === 'rejected') {
          failures.push(result.reason);
        }
      }
    }
    if (failures.length > 0) {
      logger.warn('[marketplace] MCP credential reset failed', getSafeErrorMetadata(failures[0]));
      throw failures[0];
    }
  }

  /**
   * Inspects the version, creating the server on a first approval (re-checked under the lock, so
   * two approvals never create two servers), and returns the step that moves the live server.
   */
  async function prepare(
    { listingId, versionId }: ApprovedListing,
    held: () => boolean = () => true,
  ): Promise<
    ((held?: () => boolean) => Promise<boolean>) & {
      capabilities: string[];
      unreviewed: string[];
    }
  > {
    const [listing, version] = await Promise.all([
      deps.db.getListing(listingId, { primary: true }),
      deps.db.getListingVersion(listingId, versionId, { primary: true }),
    ]);
    if (!listing || !version) {
      throw Object.assign(new Error('listing unavailable'), {
        code: ListingErrorCodes.NOT_FOUND,
      });
    }
    if (listing.state === 'removed') {
      throw Object.assign(new Error('listing unavailable'), {
        code: ListingErrorCodes.NOT_FOUND,
      });
    }
    const config = version.payload as unknown as MCPOptions;
    const authorId = listing.ownerId.toString();
    const registry = deps.getRegistry();
    const existing = await find(listingId, true);
    let parsed: ParsedServerConfig;
    let created: { serverName: string; id: string } | undefined;
    try {
      if (existing) {
        /** Inspection only: installers keep the approved config until this approval lands. */
        parsed = await registry.inspectServerUpdate(existing.serverName, config, 'DB', authorId);
      } else {
        /** A first server has no grants yet, so nobody reaches it before the approval. */
        const names = Object.keys((await deps.getAppConfig?.())?.mcpConfig ?? {});
        /** Slugs are normalized server names, so a name reserves its normalized form too. */
        const reserved = [...names, ...names.map(normalizeServerName)];
        /** A first server is created once, under the lock: a worker whose lock lapsed creates none. */
        if (!held()) {
          throw lockLost();
        }
        const added = await registry.addListingServer(config, authorId, listingId, reserved);
        parsed = added.config;
        /**
         * Creation dedupes by listing, so the row may be another worker's, stored from a different
         * version. Its config is then not this version's: inspect this payload against it, as an update does.
         */
        const stored = added.config as unknown as Record<string, unknown>;
        const same = Object.entries(config).every(([key, value]) =>
          isDeepStrictEqual(stored[key], value),
        );
        if (!same) {
          parsed = await registry.inspectServerUpdate(added.serverName, config, 'DB', authorId);
        }
        created = { serverName: added.serverName, id: added.config.dbId ?? '' };
        /** A lapsed worker leaves the server: creation dedupes by listing, so it may be a successor's. */
        if (!held()) {
          throw lockLost();
        }
        if (added.config.dbId) {
          await deps.db.setListingMaterialized(listingId, added.config.dbId);
        }
      }
    } catch (error) {
      throw notMaterialized(error);
    }
    /** OAuth the server revealed only when inspected reaches the capabilities installers are shown. */
    const revealed = inspectedCapabilities(config as unknown as MCPServerPayload, parsed);
    const listed = new Set(version.capabilities ?? []);
    const unreviewed = revealed.filter((capability) => !listed.has(capability));
    /**
     * The approved tool set: the one recorded when this version's approval was first applied
     * (a repair must not widen it), else what this inspection found. A recorded list cut at the
     * display ceiling is not the full set, so inspection decides then.
     */
    const recorded = version.approvedTools;
    const approvedTools =
      Array.isArray(recorded) && recorded.length < MCP_TOOLS_CEILING ? recorded : toolNames(parsed);
    const pinned = pinTools(parsed, approvedTools);
    const commit = async (held: () => boolean = () => true) => {
      /**
       * Approval only moves the listing forward, so an older version approved after a newer
       * one is recorded but must not roll the shared server back to its config.
       */
      const current = await deps.db.getListing(listingId, { primary: true });
      let latest = current?.latestVersionId?.toString() === versionId;
      /**
       * The latest version's config is applied even to a server this step created: an older
       * approval may have committed its own config onto that server in the meantime.
       */
      const target =
        existing ?? (created ? { serverName: created.serverName, id: created.id } : null);
      /** A worker whose lock lapsed writes nothing: the next use repairs the server under the lock. */
      if (!held()) {
        throw lockLost();
      }
      /**
       * Recorded before the server moves, so a repair after a failed write pins the same tools
       * and finds the capabilities this approval decided on already listed.
       */
      await deps.db.setListingVersionTools(versionId, toolNames(pinned));
      if (revealed.length > 0) {
        await deps.db.addListingVersionCapabilities(versionId, revealed);
      }
      if (target && latest) {
        const entries = await deps.db.findMCPServerViewerEntries(target.id);
        const [viewers, holders, stored] = await Promise.all([
          deps.db.findMCPServerViewerUserIds(entries),
          deps.db.findMCPServerOAuthTokenUserIds(target.serverName),
          existing ? deps.db.findMCPServerByObjectId(target.id) : null,
        ]);
        const audience = [...viewers, ...holders];
        const previous = stored?.config as MCPOptions | undefined;
        const next = pinned as unknown as MCPOptions;
        /** A change of where a key or token is sent invalidates what installers stored for the old destination. */
        const rebound =
          previous != null &&
          (diffApiKeyBinding(previous, next).length > 0 ||
            getChangedOAuthSecretBindingFields(previous, next).length > 0);
        if (rebound) {
          await resetCredentials(target.serverName, audience, previous, held);
        }
        /**
         * Checked again right before the write: the credential reset can outlast the lock, and a
         * newer approval that landed meanwhile applies its own config, never this older one.
         */
        if (!held()) {
          throw lockLost();
        }
        const now = await deps.db.getListing(listingId, { primary: true });
        latest = now?.latestVersionId?.toString() === versionId;
        if (latest) {
          try {
            await registry.commitDBServerUpdate(target.serverName, pinned, authorId);
          } catch (error) {
            throw notMaterialized(error);
          }
          if (!held()) {
            throw lockLost();
          }
          if (rebound) {
            /** A credential saved while the config moved is dropped too. */
            await resetCredentials(target.serverName, audience, previous, held);
          }
          /** Installers reconnect to the new config: their tool caches and live connections go. */
          /** A failed fence fails the commit: the version is not recorded, so the next use repairs and fences again. */
          await fence(audience, target.serverName, true);
        }
      }
      /** Only the latest version is recorded; an older one leaves the next use to repair the server. */
      if (latest) {
        /** A lapsed lock records nothing: the next use sees the version behind and repairs it. */
        if (!held()) {
          throw lockLost();
        }
        await deps.db.setListingMaterializedVersion(listingId, version.version);
      }
      /** A newer approval may have landed after the latest check above: report it so the caller repairs. */
      const after = await deps.db.getListing(listingId, { primary: true });
      return (after?.latestVersion ?? 0) > (after?.materializedVersion ?? 0);
    };
    return Object.assign(commit, { capabilities: revealed, unreviewed });
  }

  const api: ListingMCP = {
    serverFor,

    /** Both halves hold the listing's lock, so a repair never interleaves with an approval. */
    materialize: async (approved) => {
      if (approved.kind !== 'mcpServer') {
        return undefined;
      }
      const commit = await locked(approved.listingId, (held) => prepare(approved, held));
      return Object.assign(
        async () => {
          try {
            await locked(approved.listingId, commit);
          } catch (error) {
            /** The approval stands: a queued job applies its config, retried under the job policy. */
            await deps.db
              .enqueueListingMaterialize(approved.listingId)
              .catch((queueError) =>
                logger.error(
                  '[marketplace] MCP activation could not be queued',
                  getSafeErrorMetadata(queueError),
                ),
              );
            throw error;
          }
        },
        { capabilities: commit.capabilities, unreviewed: commit.unreviewed },
      );
    },

    async current(listingId) {
      const listing = await deps.db.getListing(listingId, { primary: true });
      const stale =
        listing?.materializedId != null &&
        listing.latestVersionId != null &&
        (listing.materializedVersion ?? 0) < (listing.latestVersion ?? 0);
      let behind = false;
      if (stale) {
        try {
          await locked(listingId, async (held) => {
            /**
             * Re-read under the lock: a takedown that finished meanwhile leaves nothing to repair,
             * and a newer approval or a repair that already ran sets what is still behind.
             */
            const now = await deps.db.getListing(listingId, { primary: true });
            if (
              !now?.latestVersionId ||
              now.state === 'removed' ||
              (now.materializedVersion ?? 0) >= (now.latestVersion ?? 0)
            ) {
              return;
            }
            const commit = await prepare(
              {
                listingId,
                versionId: now.latestVersionId.toString(),
                kind: 'mcpServer',
              },
              held,
            );
            /**
             * The approval saw fewer capabilities than the server now reveals: the previous
             * config keeps serving until a reviewed version covers them.
             */
            if (commit.unreviewed.length > 0) {
              logger.warn('[marketplace] MCP server repair refused: unreviewed capabilities', {
                listingId,
                count: commit.unreviewed.length,
              });
              behind = true;
              return;
            }
            behind = await commit(held);
          });
        } catch (error) {
          /** The previous config keeps serving; the next use tries again. */
          logger.warn('[marketplace] MCP server repair failed', getSafeErrorMetadata(error));
          behind = true;
        }
      }
      const server = await serverFor(listingId);
      return server && behind ? { ...server, behind } : server;
    },

    async activate(listingId) {
      const server = await api.current(listingId);
      if (server?.behind) {
        throw Object.assign(new Error('MCP server behind its approved version'), {
          code: ListingErrorCodes.SERVER_UNAVAILABLE,
        });
      }
    },

    async needsAuth(listingId, userId) {
      const server = await serverFor(listingId);
      if (!server?.needsAuth) {
        return false;
      }
      const config = (await deps.db.findMCPServerByObjectId(server.id))?.config as
        | MCPOptions
        | undefined;
      if (!config) {
        return true;
      }
      const auths = await getUserMCPAuthMap({
        userId,
        servers: [server.serverName],
        findPluginAuthsByKeys: deps.db.findPluginAuthsByKeys,
        throwOnError: true,
      });
      const vars = getServerCustomUserVars(auths, server.serverName);
      if (getMissingCustomUserVars(config, vars).length > 0) {
        return true;
      }
      if (config.oauth == null && server.requiresOAuth !== true) {
        return false;
      }
      return !(await deps.hasAuthorization?.(userId, server.serverName, config, {
        userMCPAuthMap: { [`${Constants.mcp_prefix}${server.serverName}`]: vars ?? {} },
      }));
    },

    async grant(serverId, serverName, userId) {
      await deps.grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.MCPSERVER,
        resourceId: serverId,
        accessRoleId: AccessRoleIds.MCPSERVER_VIEWER,
        grantedBy: userId,
      });
      await deps.getRegistry().invalidateServerAccess(serverName, userId);
    },

    async revoke(serverId, serverName, userId) {
      await deps.revokePermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.MCPSERVER,
        resourceId: serverId,
      });
      await deps.getRegistry().invalidateServerAccess(serverName, userId);
      await fence([userId], serverName, true);
    },

    /**
     * Removes the server through the registry, which deletes every ACL row on it, tombstones its
     * name and invalidates the read caches on every replica. Then each installer's shared fence
     * moves and this process drops their connections, so no replica serves the server again.
     * The audience is saved on the job step before the server goes, so a retry after a crash
     * still fences and clears OAuth credentials for it.
     */
    async takedown({ listingId, cursor, save }) {
      /** Under the materialization lock, so a first approval's server cannot appear mid-takedown. */
      await locked(listingId, async () => {
        const listing = await deps.db.getListing(listingId, { primary: true });
        if (listing?.kind !== 'mcpServer') {
          return;
        }
        const server = await find(listingId, true);
        const saved = server ? undefined : readAudience(cursor);
        if (!server && !saved) {
          await deps.db.orphanListingInstalls(listingId);
          return;
        }
        let audience = saved;
        let stored: { config?: unknown } | null = null;
        if (server) {
          const entries = await deps.db.findMCPServerViewerEntries(server.id);
          const [viewers, holders, row] = await Promise.all([
            deps.db.findMCPServerViewerUserIds(entries),
            deps.db.findMCPServerOAuthTokenUserIds(server.serverName),
            deps.db.findMCPServerByObjectId(server.id),
          ]);
          stored = row;
          const config = stripSecrets(row?.config);
          audience = {
            serverName: server.serverName,
            viewers: [...viewers],
            holders: [...holders],
            entries,
            config,
          };
          /** Only the checkpoint is capped; this run fences and cleans up the full lists. */
          const checkpoint: Audience = {
            serverName: server.serverName,
            viewers: audience.viewers.slice(0, AUDIENCE_LIMIT),
            holders: audience.holders.slice(0, AUDIENCE_LIMIT),
            entries: entries.slice(0, AUDIENCE_LIMIT),
            config,
          };
          if (!(await save(JSON.stringify(checkpoint)))) {
            throw lockLost();
          }
          try {
            await deps
              .getRegistry()
              .removeServer(server.serverName, 'DB', listing.ownerId.toString());
          } catch (error) {
            if (!(error instanceof MCPCommittedWriteError)) {
              throw error;
            }
            /** The server row is gone but its ACL cleanup was not: finish it here, or a retry would find nothing. */
            await deps.deleteAclEntries({
              resourceType: ResourceType.MCPSERVER,
              resourceId: server.id,
            });
          }
        }
        if (!audience) {
          return;
        }
        const { serverName, viewers, holders, entries } = audience;
        await fence([...viewers, ...holders], serverName, true);
        if (deps.uninstallOAuthMCP) {
          /** Installers' stored OAuth tokens and client registrations go too; a failure fails the step and retries. */
          const registry = deps.getRegistry();
          await cleanupDeletedMCPServerOAuthUsers({
            ownerUserId: listing.ownerId.toString(),
            serverName,
            serverConfig: (stored?.config as MCPOptions | undefined) ?? audience.config,
            snapshot: {
              tokenUserIds: holders,
              aclEntries: entries,
              viewerUserIds: viewers,
            },
            getTokenUserIds: () => deps.db.findMCPServerOAuthTokenUserIds(serverName),
            getUserPrincipals: (userId) => deps.db.getUserPrincipals({ userId }),
            resolveAllowlists: (userId) => registry.resolveAllowlists({ userId }),
            uninstallOAuthMCP: deps.uninstallOAuthMCP,
          });
        }
        await deps.db.orphanListingInstalls(listingId);
      });
    },
  };
  return api;
}
