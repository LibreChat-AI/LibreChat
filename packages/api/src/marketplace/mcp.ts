import { isDeepStrictEqual } from 'util';
import { logger } from '@librechat/data-schemas';
import {
  Constants,
  MCP_TOOLS_CEILING,
  ResourceType,
  PrincipalType,
  AccessRoleIds,
  ListingErrorCodes,
  getMarketplaceConfig,
  normalizeServerName,
} from 'librechat-data-provider';
import type {
  MCPOptions,
  TMarketplaceConfig,
  TMarketplaceConfigInput,
} from 'librechat-data-provider';
import type { PluginAuthMethods } from '@librechat/data-schemas';
import type {
  OAuthAclSubject,
  MCPOAuthTeardownOptions,
  MCPServerOAuthDeletionSnapshot,
} from '~/mcp/oauth/cleanup';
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
import { mapWithConcurrency } from '~/utils/promise';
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
  /** A binding change whose credential reset has not finished. */
  credentialResetPending?: boolean;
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
  /** Marks (or clears) a credential reset a binding change still owes its installers. */
  setListingCredentialReset: (listingId: string, pending: boolean) => Promise<void>;
  setListingVersionTools: (versionId: string, tools: string[]) => Promise<void>;
  /** Adds capability strings to a version, keeping the ones it has. */
  addListingVersionCapabilities: (versionId: string, capabilities: string[]) => Promise<void>;
  findMCPServerByObjectId: (id: string) => Promise<ListingMCPServerRow | null>;
  findMCPServerByListingId: (
    listingId: string,
    options?: { primary?: boolean },
  ) => Promise<ListingMCPServerRow | null>;
  /** One projected read of marketplace-owned server ids, keyed by listing id. */
  findMCPServerIdsByListingIds?: (
    listingIds: ReadonlyArray<string>,
  ) => Promise<Map<string, string>>;
  /** The MCP server ids among `serverIds` that `principals` hold VIEW on. */
  filterAccessibleMCPServerIds?: (
    principals: ReadonlyArray<{ principalType: string; principalId?: string }>,
    serverIds: ReadonlyArray<string>,
  ) => Promise<Set<string>>;
  /** View entries other than single users (groups, roles, public): few per server. */
  findMCPServerSharedViewerEntries: (serverId: string) => Promise<OAuthAclSubject[]>;
  /** One page of viewer ids (direct or through a group in `entries`), ascending after `after`. */
  findMCPServerViewerUserIdPage: (params: {
    serverId: string;
    entries: OAuthAclSubject[];
    after?: string;
    limit: number;
  }) => Promise<string[]>;
  /** One page of the users holding an OAuth credential for the server, ascending after `after`. */
  findMCPServerOAuthTokenUserIdPage: (params: {
    serverName: string;
    after?: string;
    limit: number;
  }) => Promise<string[]>;
  /** A takedown's audience pages, keyed by its job so they survive a requeue that resets cursors. */
  saveMCPAudiencePage: (page: {
    jobId: string;
    seq: number;
    ids?: string[];
    header?: Record<string, unknown>;
  }) => Promise<void>;
  getMCPAudiencePage: (
    jobId: string,
    seq: number,
  ) => Promise<{ ids: string[]; header?: Record<string, unknown> } | null>;
  deleteMCPAudiencePages: (jobId: string, options?: { after?: number }) => Promise<void>;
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
  enqueueListingMaterialize: (listingId: string, attempts?: number) => Promise<void>;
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
  /** Drops the users' cached views of the server; the merged view is invalidated once per call. */
  invalidateServerAccess(serverName: string, userIds: string | readonly string[]): Promise<void>;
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
  /** How many users one audience page holds. */
  audiencePageSize?: number;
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
  /** One projected bulk lookup of server ids by listing id; performs no writes. */
  serverIdsFor(listingIds: ReadonlyArray<string>): Promise<Map<string, string>>;
  /** Server ids among `serverIds` that `userId` holds VIEW on (restricted to `serverIds`). */
  accessibleServers?(userId: string, serverIds: ReadonlyArray<string>): Promise<Set<string>>;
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

type Limits = TMarketplaceConfig['mcp'];

/** What a takedown keeps of the server before removing it, in its audience page 0. */
interface AudienceHeader {
  serverName: string;
  /** How many viewer pages follow, numbered from 1. */
  pages: number;
  /** The shared view entries (groups, roles, public), to decide which token holders had access. */
  entries: OAuthAclSubject[];
  /** The server's stored config, kept so a retry after the removal still revokes at the provider. */
  config?: MCPOptions;
}

/** A takedown's progress: viewer pages done, then the last token holder done. */
interface AudienceProgress {
  page: number;
  holder?: string;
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

/** A takedown's saved progress; a reset or unreadable cursor starts from the first page. */
function readProgress(cursor?: string): AudienceProgress {
  try {
    const value = JSON.parse(cursor ?? '') as Partial<AudienceProgress>;
    return {
      page: typeof value.page === 'number' ? value.page : 0,
      holder: typeof value.holder === 'string' ? value.holder : undefined,
    };
  } catch {
    return { page: 0 };
  }
}

/** The header a takedown wrote before removing the server, or undefined without a valid one. */
function readHeader(header?: Record<string, unknown>): AudienceHeader | undefined {
  return typeof header?.serverName === 'string' &&
    typeof header.pages === 'number' &&
    Array.isArray(header.entries)
    ? (header as unknown as AudienceHeader)
    : undefined;
}

/** The error a worker throws once its listing lock lapsed; the next use repairs the server. */
const lockLost = (): Error =>
  Object.assign(new Error('MCP server lock lost'), { code: ListingErrorCodes.SERVER_UNAVAILABLE });

export function createListingMCP(deps: ListingMCPDeps): ListingMCP {
  /**
   * `primary` reads that gate a write come from the primary, never a lagging secondary.
   * Pointer repair runs only when `repair` is supplied by the locked materialization path,
   * never on read paths.
   */
  async function findRecord(
    listingId: string,
    options: { primary?: boolean; repair?: () => boolean } = {},
  ) {
    const primary = options.primary === true;
    const listing = await deps.db.getListing(listingId, primary ? { primary } : undefined);
    const server = listing?.materializedId
      ? await deps.db.findMCPServerByObjectId(listing.materializedId.toString())
      : /** A server created before its id was recorded on the listing is still the listing's. */
        await deps.db.findMCPServerByListingId(listingId, primary ? { primary } : undefined);
    if (server && !listing?.materializedId && options.repair?.()) {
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
          config: server.config as MCPOptions | undefined,
        }
      : null;
  }

  async function serverFor(listingId: string) {
    const found = await findRecord(listingId);
    if (!found) {
      return null;
    }
    const { config: _config, ...summary } = found;
    return summary;
  }

  async function serverIdsFor(listingIds: ReadonlyArray<string>): Promise<Map<string, string>> {
    const unique = [...new Set(listingIds)];
    if (unique.length === 0) {
      return new Map();
    }
    if (deps.db.findMCPServerIdsByListingIds) {
      return deps.db.findMCPServerIdsByListingIds(unique);
    }
    const found = await Promise.all(
      unique.map(async (id) => [id, (await serverFor(id))?.id] as const),
    );
    return new Map(
      found.filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    );
  }

  const accessibleServers = deps.db.filterAccessibleMCPServerIds
    ? async (userId: string, serverIds: ReadonlyArray<string>): Promise<Set<string>> => {
        const unique = [...new Set(serverIds)];
        if (unique.length === 0) {
          return new Set();
        }
        const principals = (await deps.db.getUserPrincipals({ userId })).map(
          ({ principalType, principalId }) => ({
            principalType,
            principalId: principalId == null ? undefined : String(principalId),
          }),
        );
        return deps.db.filterAccessibleMCPServerIds!(principals, unique);
      }
    : undefined;

  /** Calls `each` with every page a reader yields, in id order, until a page comes back empty. */
  async function eachPage(
    read: (after?: string) => Promise<string[]>,
    each: (ids: string[]) => Promise<void>,
    after?: string,
  ): Promise<void> {
    for (let ids = await read(after); ids.length > 0; ids = await read(after)) {
      await each(ids);
      after = ids[ids.length - 1];
    }
  }

  /** The server's viewers, page by page; `entries` are its shared view entries. */
  const viewerPages =
    (serverId: string, entries: OAuthAclSubject[], limit: number) =>
    (after?: string): Promise<string[]> =>
      deps.db.findMCPServerViewerUserIdPage({
        serverId,
        entries,
        after,
        limit: deps.audiencePageSize ?? limit,
      });

  /** The users holding an OAuth credential for the server, page by page. */
  const holderPages =
    (serverName: string, limit: number) =>
    (after?: string): Promise<string[]> =>
      deps.db.findMCPServerOAuthTokenUserIdPage({
        serverName,
        after,
        limit: deps.audiencePageSize ?? limit,
      });

  /**
   * Moves each user's access generation, drops their cached tools and closes their connection;
   * every step runs before a failure is reported so the caller can retry.
   */
  async function fence(userIds: string[], serverName: string, concurrency: number): Promise<void> {
    const users = [...new Set(userIds)];
    const [access, perUser] = await Promise.all([
      Promise.allSettled([deps.getRegistry().invalidateServerAccess(serverName, users)]),
      mapWithConcurrency(users, concurrency, (userId) =>
        Promise.allSettled([
          deps.invalidateCachedTools({ userId, serverName }),
          deps.getMCPManager()?.disconnectUserConnection(userId, serverName),
        ]),
      ),
    ]);
    const failure = [...access, ...perUser.flat()].find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (!failure) {
      return;
    }
    logger.warn('[marketplace] MCP connection fence failed', getSafeErrorMetadata(failure.reason));
    throw failure.reason;
  }

  const lock = deps.lock ?? createDistributedLock();

  /** Runs `work` holding the listing's server lock; a busy lock refuses with a retryable code. */
  async function locked<T>(
    listingId: string,
    work: (held: () => boolean, limits: Limits) => Promise<T>,
  ): Promise<T> {
    const key = `marketplace:listing-mcp:${listingId}`;
    const app = await deps.getAppConfig?.();
    const limits = getMarketplaceConfig(app?.config?.marketplace).mcp;
    const ms = limits.lockMs;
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
      return await work(() => !lost && Date.now() <= confirmed, limits);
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
    batch: number,
  ): Promise<void> {
    const pluginKey = `${Constants.mcp_prefix}${serverName}`;
    const registry = deps.getRegistry();
    const users = [...new Set(userIds)];
    const failures: unknown[] = [];
    for (let offset = 0; offset < users.length; offset += batch) {
      /** A long reset can outlast the lock: a lapsed worker stops before the next batch. */
      if (!held()) {
        throw lockLost();
      }
      const results = await Promise.allSettled(
        users.slice(offset, offset + batch).map(async (userId) => {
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
    ((held: () => boolean, limits: Limits) => Promise<boolean>) & {
      capabilities: string[];
      unreviewed: string[];
      approvedTools: string[];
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
    const { tools: snapshot, ...definition } = version.payload as MCPServerPayload;
    const config = definition as MCPOptions;
    const authorId = listing.ownerId.toString();
    const registry = deps.getRegistry();
    const existing = await findRecord(listingId, { primary: true, repair: held });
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
     * The approved tool set: the one recorded when this version's approval was first applied,
     * else what this inspection found. A recorded set always wins, even one stored at the
     * ceiling: a repair may only narrow the reviewed set, never add a tool the server started
     * advertising since.
     */
    const recorded = version.approvedTools;
    if (
      recorded == null &&
      snapshot == null &&
      parsed.tools == null &&
      (configNeedsAuth(config) || parsed.requiresOAuth)
    ) {
      throw Object.assign(new Error('Missing reviewed tool catalog'), {
        code: ListingErrorCodes.CATALOG_REQUIRED,
      });
    }
    const approvedTools = recorded ?? snapshot ?? toolNames(parsed).slice(0, MCP_TOOLS_CEILING);
    const pinned = pinTools(parsed, approvedTools);
    const commit = async (held: () => boolean, limits: Limits) => {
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
      /** Legacy approvals may lack a snapshot. Never replace the tools saved by approval. */
      if (recorded == null) {
        await deps.db.setListingVersionTools(versionId, approvedTools);
      }
      if (revealed.length > 0) {
        await deps.db.addListingVersionCapabilities(versionId, revealed);
      }
      if (target && latest) {
        const [entries, stored] = await Promise.all([
          deps.db.findMCPServerSharedViewerEntries(target.id),
          existing ? deps.db.findMCPServerByObjectId(target.id) : null,
        ]);
        /** Viewers then token holders, a page at a time; a user in both is visited twice, harmlessly. */
        const audience = async (each: (ids: string[]) => Promise<void>) => {
          await eachPage(viewerPages(target.id, entries, limits.audiencePageSize), each);
          await eachPage(holderPages(target.serverName, limits.audiencePageSize), each);
        };
        const previous = stored?.config as MCPOptions | undefined;
        const reset = () =>
          audience((ids) =>
            resetCredentials(target.serverName, ids, previous, held, limits.resetConcurrency),
          );
        const next = pinned as unknown as MCPOptions;
        /**
         * A change of where a key or token is sent invalidates what installers stored for the old
         * destination. A reset an earlier attempt left unfinished (its server already moved, so the
         * stored config no longer differs) still runs, against the config now stored.
         */
        const rebound =
          current?.credentialResetPending === true ||
          (previous != null &&
            (diffApiKeyBinding(previous, next).length > 0 ||
              getChangedOAuthSecretBindingFields(previous, next).length > 0));
        if (rebound) {
          /** Recorded before anything moves, so a stop at any point leaves the reset owed. */
          await deps.db.setListingCredentialReset(listingId, true);
          await reset();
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
            await reset();
            await deps.db.setListingCredentialReset(listingId, false);
          }
          /** Installers reconnect to the new config: their tool caches and live connections go. */
          /** A failed fence fails the commit: the version is not recorded, so the next use repairs and fences again. */
          await audience((ids) => fence(ids, target.serverName, limits.fenceConcurrency));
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
    return Object.assign(commit, { capabilities: revealed, unreviewed, approvedTools });
  }

  const api: ListingMCP = {
    serverFor,
    serverIdsFor,
    ...(accessibleServers && { accessibleServers }),

    /** Both halves hold the listing's lock, so a repair never interleaves with an approval. */
    materialize: async (approved) => {
      if (approved.kind !== 'mcpServer') {
        return undefined;
      }
      const { commit, activationAttempts } = await locked(
        approved.listingId,
        async (held, limits) => ({
          commit: await prepare(approved, held),
          activationAttempts: limits.activationAttempts,
        }),
      );
      return Object.assign(
        async () => {
          try {
            await locked(approved.listingId, commit);
          } catch (error) {
            /** The approval stands: a queued job applies its config, retried under the job policy. */
            await deps.db
              .enqueueListingMaterialize(approved.listingId, activationAttempts)
              .catch((queueError) =>
                logger.error(
                  '[marketplace] MCP activation could not be queued',
                  getSafeErrorMetadata(queueError),
                ),
              );
            throw error;
          }
        },
        {
          capabilities: commit.capabilities,
          unreviewed: commit.unreviewed,
          approvedTools: commit.approvedTools,
        },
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
          await locked(listingId, async (held, limits) => {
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
            behind = await commit(held, limits);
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
      const server = await findRecord(listingId);
      if (!server?.needsAuth) {
        return false;
      }
      const config = server.config;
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
      /** The fence drops the user's cached view of the server along with their connection. */
      await fence([userId], serverName, 1);
    },

    /**
     * Removes the server through the registry, which deletes every ACL row on it, tombstones its
     * name and invalidates the read caches on every replica. Its viewers are first written as
     * pages keyed by the job, since the removal deletes the grants that name them; after it, each
     * page is fenced and its OAuth credentials cleared, then the remaining token holders. Pages
     * survive a requeue that resets the cursor, so a rerun restarts from the first page and
     * fences again, idempotently. They are deleted once the step is done.
     */
    async takedown({ jobId, listingId, cursor, save }) {
      /** Under the materialization lock, so a first approval's server cannot appear mid-takedown. */
      await locked(listingId, async (_held, limits) => {
        const listing = await deps.db.getListing(listingId, { primary: true });
        if (listing?.kind !== 'mcpServer') {
          return;
        }
        const owner = listing.ownerId.toString();
        const server = await findRecord(listingId, { primary: true });
        let config: MCPOptions | undefined;
        let progress = readProgress(cursor);
        if (server) {
          const [entries, row] = await Promise.all([
            deps.db.findMCPServerSharedViewerEntries(server.id),
            deps.db.findMCPServerByObjectId(server.id),
          ]);
          config = row?.config as MCPOptions | undefined;
          /** The header goes last: without it, a rerun treats the pages as incomplete. */
          await deps.db.deleteMCPAudiencePages(jobId);
          let pages = 0;
          await eachPage(viewerPages(server.id, entries, limits.audiencePageSize), async (ids) => {
            pages += 1;
            await deps.db.saveMCPAudiencePage({ jobId, seq: pages, ids });
          });
          const header: AudienceHeader = {
            serverName: server.serverName,
            pages,
            entries,
            config: stripSecrets(row?.config),
          };
          await deps.db.saveMCPAudiencePage({
            jobId,
            seq: 0,
            header: header as unknown as Record<string, unknown>,
          });
          progress = { page: 0 };
          if (!(await save(JSON.stringify(progress)))) {
            throw lockLost();
          }
          try {
            await deps.getRegistry().removeServer(server.serverName, 'DB', owner);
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
        const header = readHeader((await deps.db.getMCPAudiencePage(jobId, 0))?.header);
        if (!header) {
          await deps.db.orphanListingInstalls(listingId);
          return;
        }
        const { serverName, entries } = header;
        const registry = deps.getRegistry();
        /** Installers' stored OAuth tokens and client registrations go too; a failure fails the step and retries. */
        const clean = async (snapshot: MCPServerOAuthDeletionSnapshot, ownerUserId?: string) => {
          if (!deps.uninstallOAuthMCP) {
            return;
          }
          await cleanupDeletedMCPServerOAuthUsers({
            ownerUserId,
            serverName,
            serverConfig: config ?? header.config,
            snapshot,
            getUserPrincipals: (userId) => deps.db.getUserPrincipals({ userId }),
            resolveAllowlists: (userId) => registry.resolveAllowlists({ userId }),
            uninstallOAuthMCP: deps.uninstallOAuthMCP,
          });
        };
        const advance = async (next: AudienceProgress) => {
          if (!(await save(JSON.stringify(next)))) {
            throw lockLost();
          }
        };
        for (let seq = progress.page + 1; seq <= header.pages; seq++) {
          const ids = (await deps.db.getMCPAudiencePage(jobId, seq))?.ids ?? [];
          await fence(ids, serverName, limits.fenceConcurrency);
          await clean({ tokenUserIds: [], aclEntries: entries, viewerUserIds: ids });
          await advance({ page: seq });
        }
        /** Holders left once the viewers are cleared: credentials kept by users outside the pages. */
        await eachPage(
          holderPages(serverName, limits.audiencePageSize),
          async (ids) => {
            await fence(ids, serverName, limits.fenceConcurrency);
            await clean({ tokenUserIds: ids, aclEntries: entries, viewerUserIds: [] });
            await advance({ page: header.pages, holder: ids[ids.length - 1] });
          },
          progress.holder,
        );
        await clean({ tokenUserIds: [], aclEntries: [] }, owner);
        await deps.db.orphanListingInstalls(listingId);
        await deps.db.deleteMCPAudiencePages(jobId);
      });
    },
  };
  return api;
}
