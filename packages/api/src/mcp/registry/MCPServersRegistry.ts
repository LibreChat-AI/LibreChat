import { createHash } from 'crypto';
import { logger, encryptV2, decryptV2, scopedCacheKey } from '@librechat/data-schemas';
import {
  DEFAULT_MCP_APPS_POLICY,
  isProcessMCPServerConfig,
  resolveMCPAppsPolicy,
} from 'librechat-data-provider';
import type { TMCPAppsPolicy } from 'librechat-data-provider';
import type { IServerConfigsRepositoryInterface } from './ServerConfigsRepositoryInterface';
import type { ReadThroughTransforms, FillToken } from './cache/ReadThroughAllCache';
import type { Sealer } from '~/crypto/sealer';
import type * as t from '~/mcp/types';
import {
  ServerConfigsCacheFactory,
  APP_CACHE_NAMESPACE,
  CONFIG_CACHE_NAMESPACE,
} from './cache/ServerConfigsCacheFactory';
import {
  MCPCommittedWriteError,
  MCPInspectionFailedError,
  isMCPDomainNotAllowedError,
} from '~/mcp/errors';
import { normalizeLegacyHeaderMaps, normalizeLegacyHeaderMapsIn } from './compat';
import { canBackfillSharedServerInstructions, isUserSourced } from '~/mcp/utils';
import { ReadThroughAllCache } from './cache/ReadThroughAllCache';
import { isPluginSourced, MCP_PLUGIN_SOURCE } from '~/utils/env';
import { requireApiKeyReentryForRebinding } from './reentry';
import { ReadThroughCache } from './cache/ReadThroughCache';
import { MCPServerInspector } from './MCPServerInspector';
import { ServerConfigsDB } from './db/ServerConfigsDB';
import { getRunSecrets } from '~/agents/host/context';
import { getSafeErrorMetadata } from '~/utils/errors';
import { markSignInSecrets } from './cache/seal';
import { withSecretMarks } from '~/mcp/sealed';
import { RunReads } from './cache/RunReads';
import { HiddenServers } from './hidden';
import { cacheConfig } from '~/cache';
import { withTimeout } from '~/utils';

const NO_HIDDEN_SERVERS: ReadonlySet<string> = new Set();

/** How long a failure stub is considered fresh before re-attempting inspection (5 minutes). */
const CONFIG_STUB_RETRY_MS = 5 * 60 * 1000;

/** A request stopped while its config initialization was still queued. Healthy
 * joiners retry ownership instead of inheriting that request-local cancellation. */
export class MCPConfigInitializationCanceledError extends Error {}

/** Cached configs carry decrypted oauth/apiKey credentials, so the shared
 *  stores only ever see ciphertext; plaintext stays in process memory,
 *  exactly where it lived before these caches became shared.
 *
 *  Decoding also normalizes legacy header maps, because a replica running older
 *  code fills these stores from its own database reads: without it, a rolling
 *  deployment would keep serving a config the runtime schemas reject, from a
 *  cache hit that never reaches the repository's own normalization. */
function serverMapStoreTransforms(): ReadThroughTransforms<Record<string, t.ParsedServerConfig>> {
  return {
    encode: async (value) => encryptV2(JSON.stringify(value)),
    decode: async (raw) =>
      normalizeLegacyHeaderMapsIn(
        JSON.parse(await decryptV2(raw)) as Record<string, t.ParsedServerConfig>,
      ),
  };
}

/** The per-server cache also negative-caches lookups, so its envelope keeps a
 *  stored "absent" (null) distinguishable from "not cached". */
function perServerStoreTransforms(): ReadThroughTransforms<t.ParsedServerConfig | undefined> {
  return {
    encode: async (value) => encryptV2(JSON.stringify({ config: value ?? null })),
    decode: async (raw) => {
      const decoded = JSON.parse(await decryptV2(raw)) as {
        config: t.ParsedServerConfig | null;
      };
      return decoded.config == null ? undefined : normalizeLegacyHeaderMaps(decoded.config);
    },
  };
}

/**
 * Provenance to persist for a config being stored in `tier`.
 *
 * SECURITY INVARIANT — an Agent Plugins server keeps its own `'plugin'` marker
 * rather than taking the tier's tag. `processMCPEnv` reads that marker to decide
 * whether a `${VAR}` the plugin authored stays literal, so retagging here would
 * expand host secrets into a plugin-controlled header or URL at both inspection
 * and connect time. Only operator-loaded tiers may carry the marker: a DB entry
 * is user-authored and is always `'user'`, so user input can never claim plugin
 * provenance and skip the sandboxed placeholder rules.
 */
function resolveServerSource(
  config: t.ParsedServerConfig,
  tier: t.MCPServerSource,
): t.MCPServerSource {
  if (tier === 'user') {
    return 'user';
  }
  return isPluginSourced(config) ? MCP_PLUGIN_SOURCE : tier;
}

/**
 * Source an overlaid config should carry when a Config-tier override shadows a
 * same-name base entry. The base's source is normally inherited so downstream
 * recovery routes to the base's storage tier.
 *
 * SECURITY INVARIANT — a remote `'plugin'` base is the exception: its no-resolve
 * provenance must never transfer to an operator-authored override, or
 * `processMCPEnv` would stop resolving the operator's own `${VAR}` placeholders.
 * The override supersedes a remote plugin server, so it keeps its own trusted
 * source instead. Process-backed base entries never reach this overlay path.
 */
function overlaySource(
  base: t.ParsedServerConfig,
  override: t.ParsedServerConfig,
): t.MCPServerSource | undefined {
  if (base.source === MCP_PLUGIN_SOURCE) {
    return override.source ?? 'config';
  }
  return base.source;
}

/**
 * Fields an admin override can legitimately set. Used to detect whether a
 * resolved entry differs from its YAML base so unmodified YAML servers can
 * skip lazy-init (avoids per-request inspect storms and prevents these
 * servers from being cached in the config tier).
 */
const ADMIN_CONFIGURABLE_FIELDS = [
  'type',
  'command',
  'args',
  'env',
  'stderr',
  'url',
  'headers',
  'requestHeaders',
  'proxy',
  'requiresOAuth',
  'oauthPrompt',
  'oauthToolCatalog',
  'apiKey',
  'oauth',
  'oauth_headers',
  'obo',
  'title',
  'description',
  'iconPath',
  'startup',
  'chatMenu',
  'toolFilter',
  'omitEmptyOptionalArgs',
  'serverInstructions',
  'customUserVars',
  'protocol',
  'timeout',
  'maxTimeout',
  'resend',
  'sseReadTimeout',
  'oauthRefreshWaitTimeout',
  'oauthRefreshCoordination',
  'oauthPersistenceWaitTimeout',
  'initTimeout',
] as const;

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return a === b;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  const bKeys = Object.keys(bObj);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bObj, key)) return false;
    if (!deepEqual(aObj[key], bObj[key])) return false;
  }
  return true;
}

/**
 * True when `candidate` matches `yamlEntry` on every admin-configurable field.
 * Field-wise comparison rather than whole-object equality: inspector-derived
 * fields (`tools`, `updatedAt`, `resolvedInstructions`, ...) may legitimately
 * differ between a stored entry and the effective config a connection used.
 */
function matchesAdminConfigurableFields(
  yamlEntry: t.ParsedServerConfig,
  candidate: t.ParsedServerConfig,
): boolean {
  const yamlRecord = yamlEntry as unknown as Record<string, unknown>;
  const candidateRecord = candidate as unknown as Record<string, unknown>;
  return ADMIN_CONFIGURABLE_FIELDS.every((field) =>
    deepEqual(yamlRecord[field], candidateRecord[field]),
  );
}

function isPlainObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A value librechat.yaml set that the candidate lacks: the whole field, or one of its keys. */
function dropsValue(yamlValue: unknown, value: unknown): boolean {
  if (yamlValue === undefined) return false;
  if (value === undefined) return true;
  if (!isPlainObject(yamlValue) || !isPlainObject(value)) return false;
  return Object.keys(yamlValue).some((key) => !Object.prototype.hasOwnProperty.call(value, key));
}

/**
 * Whether a config-tier candidate takes away something its librechat.yaml options set: an
 * admin-configurable field, or one key of a record such as `headers` (a tombstone, or an
 * inherited secret the merge dropped). A candidate without a transport (`url` or `command`) is
 * not a server definition, only fields written over a hidden server, and takes nothing away.
 */
function dropsYamlValues(yamlOptions: t.MCPOptions, candidate: t.ParsedServerConfig): boolean {
  const yamlRecord = yamlOptions as unknown as Record<string, unknown>;
  const candidateRecord = candidate as unknown as Record<string, unknown>;
  if (candidateRecord.url == null && candidateRecord.command == null) {
    return false;
  }
  return ADMIN_CONFIGURABLE_FIELDS.some((field) =>
    dropsValue(yamlRecord[field], candidateRecord[field]),
  );
}

const CONFIG_SERVER_INIT_TIMEOUT_MS = (() => {
  const raw = process.env.MCP_INIT_TIMEOUT_MS;
  if (raw == null) {
    return 30_000;
  }
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 30_000;
})();

/** Request context for resolving the effective MCP allowlists. */
export type MCPAllowlistContext = Partial<t.MCPPrincipal>;

/**
 * Resolves the effective MCP policy for a request: the `mcpSettings` allowlists and apps
 * policy, plus the servers the principal's config keeps. Injected from the app layer (where
 * the merged, tenant-scoped config lives) so the registry keeps no app-config dependency.
 * Reads the ALS tenant context internally; pass the acting user to also pick up user/role-
 * scoped overrides. Must reject, not fall back to the base config, when the principal's
 * config cannot be resolved.
 */
export type MCPAllowlistResolver = (ctx?: MCPAllowlistContext) => Promise<{
  allowedDomains?: string[] | null;
  allowedAddresses?: string[] | null;
  mcpApps: TMCPAppsPolicy;
  /**
   * Server names in the principal's resolved `mcpConfig`; a librechat.yaml server missing
   * from it is hidden for that principal. A resolver that omits it hides nothing.
   */
  serverNames?: string[];
}>;

/** Drops hidden servers from a lookup result. A user-tier entry is the user's own and stays. */
function omitHiddenServers(
  configs: Record<string, t.ParsedServerConfig>,
  hidden: ReadonlySet<string>,
): Record<string, t.ParsedServerConfig> {
  return Object.fromEntries(
    Object.entries(configs).filter(([name, config]) => !hidden.has(name) || isUserSourced(config)),
  );
}

/** Effective allowlists resolved for a request. */
interface ResolvedMCPAllowlists {
  allowedDomains?: string[] | null;
  allowedAddresses?: string[] | null;
}

/** The stored entry a reinspection reads and writes back to. */
interface ReinspectionTarget {
  configRepo: IServerConfigsRepositoryInterface;
  serverName: string;
  storageLocation: 'CACHE' | 'DB';
  userId?: string;
}

/** What everybody who has the server shares, apart from how this person comes to have it. */
function splitReach({ consumeOnly, conveyedBy, ...config }: t.AddedServer): {
  config: t.MCPOptions & Pick<t.AddedServer, 'source' | 'pluginId'>;
  reach: Pick<t.AddedServer, 'consumeOnly' | 'conveyedBy'>;
} {
  return { config, reach: consumeOnly ? { consumeOnly, conveyedBy } : {} };
}

/**
 * Central registry for managing MCP server configurations.
 * Authoritative source of truth for all MCP servers provided by LibreChat.
 *
 * Uses a three-layer architecture:
 * - YAML Cache (cacheConfigsRepo): Operator-defined configs loaded at startup (in-memory or Redis)
 * - Config Cache (configCacheRepo): Admin-defined configs from Config overrides, lazily initialized
 * - DB Repository (dbConfigsRepo): User-provided configs created at runtime (MongoDB + ACL)
 *
 * Query priority: Config cache → YAML cache → DB.
 */
export class MCPServersRegistry {
  private static instance: MCPServersRegistry;

  private readonly dbConfigsRepo: ServerConfigsDB;
  private readonly cacheConfigsRepo: IServerConfigsRepositoryInterface;
  private readonly configCacheRepo: IServerConfigsRepositoryInterface;
  /** YAML-derived base allowlists; used at boot and as the fallback when no resolver is set. */
  private readonly allowedDomains?: string[] | null;
  private readonly allowedAddresses?: string[] | null;
  private readonly mcpApps: TMCPAppsPolicy;
  /** Resolves the per-request (tenant-scoped) merged allowlists; falls back to the base above. */
  private readonly allowlistResolver?: MCPAllowlistResolver;
  private readonly readThroughCache: ReadThroughCache<t.ParsedServerConfig | undefined>;
  private readonly readThroughCacheAll: ReadThroughAllCache<Record<string, t.ParsedServerConfig>>;
  /** In place of the two above, in a process that cannot open their entries. */
  private readonly runReads: RunReads<t.ParsedServerConfig | undefined>;
  private readonly runReadsAll: RunReads<Record<string, t.ParsedServerConfig>>;
  private readonly pendingGetAllPromises = new Map<
    string,
    {
      generation: string;
      promise: Promise<Record<string, t.ParsedServerConfig>>;
    }
  >();

  /** Tracks in-flight config server initializations to prevent duplicate work. */
  private readonly pendingConfigInits = new Map<
    string,
    Promise<t.ParsedServerConfig | undefined>
  >();

  /** In-flight reinspections, shared by callers that would inspect the same stored entry
   *  under the same allowlists. */
  private readonly pendingReinspections = new Map<string, Promise<t.AddServerResult>>();

  /** The in-flight reinspection each settling flight waits on, by key, so waits never form a cycle. */
  private readonly reinspectionWaits = new Map<string, string>();

  /** Memoized YAML server names — set once after boot-time init, never changes. */
  private yamlServerNames: Set<string> | null = null;
  private yamlServerNamesPromise: Promise<Set<string>> | null = null;

  /**
   * librechat.yaml server options as configured, before inspection adds derived fields.
   * Every process sets it at MCP init, including followers that reuse a shared YAML cache,
   * and it survives `reset()`, which runs right after it is set.
   */
  private yamlServerOptions: ReadonlyMap<string, t.MCPOptions> = new Map();
  /** The librechat.yaml servers each principal's config hides. */
  private readonly hiddenServers: HiddenServers;

  constructor(
    mongoose: typeof import('mongoose'),
    allowedDomains?: string[] | null,
    allowedAddresses?: string[] | null,
    allowlistResolver?: MCPAllowlistResolver,
    mcpApps: TMCPAppsPolicy = resolveMCPAppsPolicy(),
    private readonly sealed = false,
    private readonly sealer?: Sealer | undefined,
    /** Starts the programs of `stdio` servers. Unset where they run in this process. */
    public readonly programs?: t.ProgramStarter | undefined,
    private readonly findAddedServers?: t.FindAddedServers | undefined,
  ) {
    this.dbConfigsRepo = new ServerConfigsDB(mongoose, sealed);
    this.cacheConfigsRepo = ServerConfigsCacheFactory.create(APP_CACHE_NAMESPACE, false, sealer);
    this.configCacheRepo = ServerConfigsCacheFactory.create(CONFIG_CACHE_NAMESPACE, false, sealer);
    this.allowedDomains = allowedDomains;
    this.allowedAddresses = allowedAddresses;
    this.allowlistResolver = allowlistResolver;
    this.mcpApps = mcpApps;

    const ttl = cacheConfig.MCP_REGISTRY_CACHE_TTL;
    /** Their entries are encrypted, and one that does not open is deleted for everyone. */
    const readTtl = sealed ? 0 : ttl;
    this.runReads = new RunReads(ttl);
    this.runReadsAll = new RunReads(ttl);

    /** Per-server entries are invalidated by targeted deletes. */
    this.readThroughCache = new ReadThroughCache<t.ParsedServerConfig | undefined>(
      'mcp-registry-read-through',
      readTtl,
      perServerStoreTransforms(),
    );

    this.readThroughCacheAll = new ReadThroughAllCache<Record<string, t.ParsedServerConfig>>(
      'mcp-registry-read-through-all',
      readTtl,
      serverMapStoreTransforms(),
    );

    this.hiddenServers = new HiddenServers(
      ttl,
      allowlistResolver && (async (principal) => (await allowlistResolver(principal)).serverNames),
    );
  }

  /**
   * Creates and initializes the singleton MCPServersRegistry instance.
   *
   * @param sealed For a process that cannot open stored credentials. It holds their marks, reads
   * nothing from the caches that are encrypted, and leaves inspecting a server to the web process.
   * @param sealer Encrypts the credentials of a sign-in where inspected servers are shared.
   * @param programs Starts the programs of `stdio` servers somewhere else than in this process.
   * @param findAddedServers Finds the servers a person has beside the stored ones.
   */
  public static createInstance(
    mongoose: typeof import('mongoose'),
    allowedDomains?: string[] | null,
    allowedAddresses?: string[] | null,
    allowlistResolver?: MCPAllowlistResolver,
    mcpApps?: TMCPAppsPolicy,
    sealed?: boolean,
    sealer?: Sealer,
    programs?: t.ProgramStarter,
    findAddedServers?: t.FindAddedServers,
  ): MCPServersRegistry {
    if (!mongoose) {
      throw new Error(
        'MCPServersRegistry creation failed: mongoose instance is required for database operations. ' +
          'Ensure mongoose is initialized before creating the registry.',
      );
    }
    if (MCPServersRegistry.instance) {
      logger.debug('[MCPServersRegistry] Returning existing instance');
      return MCPServersRegistry.instance;
    }
    logger.info('[MCPServersRegistry] Creating new instance');
    MCPServersRegistry.instance = new MCPServersRegistry(
      mongoose,
      allowedDomains,
      allowedAddresses,
      allowlistResolver,
      mcpApps,
      sealed,
      sealer,
      programs,
      findAddedServers,
    );
    return MCPServersRegistry.instance;
  }

  /** Returns the singleton MCPServersRegistry instance */
  public static getInstance(): MCPServersRegistry {
    if (!MCPServersRegistry.instance) {
      throw new Error('MCPServersRegistry has not been initialized.');
    }
    return MCPServersRegistry.instance;
  }

  private inspect(
    serverName: string,
    config: t.MCPOptions,
    { allowedDomains, allowedAddresses }: ResolvedMCPAllowlists,
  ): Promise<t.ParsedServerConfig> {
    return MCPServerInspector.inspect(
      serverName,
      config,
      undefined,
      allowedDomains,
      allowedAddresses,
      ...(this.programs ? [this.programs] : []),
    );
  }

  /** YAML base allowlist (boot/fallback). For request-time decisions use {@link resolveAllowlists}. */
  public getAllowedDomains(): string[] | null | undefined {
    return this.allowedDomains;
  }

  /** YAML base allowlist (boot/fallback). For request-time decisions use {@link resolveAllowlists}. */
  public getAllowedAddresses(): string[] | null | undefined {
    return this.allowedAddresses;
  }

  /** YAML base executable-UI policy used when no request resolver is available. */
  public getMCPAppsPolicy(): TMCPAppsPolicy {
    return this.mcpApps;
  }

  /**
   * Records the librechat.yaml server options this process was configured with, before
   * inspection. They decide which servers a principal can hide and whether a resolved entry
   * differs from librechat.yaml when a field was removed.
   */
  public setYamlServerOptions(rawConfigs: t.MCPServers): void {
    this.yamlServerOptions = new Map(Object.entries(rawConfigs ?? {}));
    this.hiddenServers.setYamlServers(rawConfigs);
  }

  /**
   * librechat.yaml servers a resolved `mcpConfig` hides: hideable servers the merge removed
   * (a `mcpServers.<name>` tombstone). Plugin, user-tier and process-backed servers are never
   * hidden, and a missing `mcpConfig` hides every hideable server. A config that fell back to
   * librechat.yaml on a failed read hides nothing, so access decisions come from
   * {@link resolveHiddenServerNames}; this can only narrow them.
   */
  public getHiddenServerNames(
    mcpConfig?: Readonly<Record<string, t.MCPOptions>> | null,
  ): ReadonlySet<string> {
    return this.hiddenServers.hiddenIn(mcpConfig);
  }

  /**
   * Resolves the servers hidden for a principal from a strict read of the principal's config,
   * memoized in process for `MCP_REGISTRY_CACHE_TTL` and cleared with the config cache. When
   * that config cannot be read, every hideable server is hidden: hiding is an access boundary,
   * and the base config is broader than the scope that decides it.
   */
  public resolveHiddenServerNames(principal: t.MCPPrincipal): Promise<ReadonlySet<string>> {
    return this.hiddenServers.forPrincipal(principal);
  }

  /**
   * Whether checkout must refuse a config a caller resolved earlier: a hideable librechat.yaml
   * server the principal's config now hides. A user-tier config is the user's own and an
   * app-level checkout (no user) has no principal to hide it from.
   */
  public async isHiddenFromPrincipal(
    serverName: string,
    config: t.ParsedServerConfig,
    principal?: t.MCPLookupUser,
  ): Promise<boolean> {
    const userId = principal?.id;
    if (!userId || !this.hiddenServers.isHideable(serverName) || isUserSourced(config)) {
      return false;
    }
    const hidden = await this.resolveHiddenServerNames({
      userId,
      role: principal?.role,
      idOnTheSource: principal?.idOnTheSource,
    });
    return hidden.has(serverName);
  }

  /**
   * The librechat.yaml servers hidden from the acting user, for a caller that reads the
   * user-less catalog on that user's behalf (such as server instructions bound for the model).
   * A caller with no user hides nothing.
   */
  public async getUserHiddenServerNames(user?: t.MCPLookupUser): Promise<ReadonlySet<string>> {
    const hidden = await this.getLookupHiddenServerNames(user?.id, user?.role, {
      idOnTheSource: user?.idOnTheSource,
    });
    return hidden ?? NO_HIDDEN_SERVERS;
  }

  /**
   * The hidden set a lookup must apply, or undefined when hiding cannot change its result:
   * an opt-out, an app-level lookup with no user, no hideable server, or a single-server
   * lookup for a name no principal can hide.
   */
  private async getLookupHiddenServerNames(
    userId: string | undefined,
    role: string | undefined,
    options: t.MCPServerLookupOptions | undefined,
    serverName?: string,
  ): Promise<ReadonlySet<string> | undefined> {
    if (!userId || options?.includeHidden || this.hiddenServers.getHideable().size === 0) {
      return undefined;
    }
    if (serverName != null && !this.hiddenServers.isHideable(serverName)) {
      return undefined;
    }
    return this.resolveHiddenServerNames({ userId, role, idOnTheSource: options?.idOnTheSource });
  }

  /**
   * Resolves the effective domain/address allowlists for the current request.
   *
   * MCP allowlists live in `mcpSettings`, which is tenant/principal-scoped admin config, so
   * they must be read per-request from the merged config — not from a process-global value
   * that would leak across tenants. The injected resolver reads the ALS tenant context; pass
   * the acting user so user/role-scoped overrides resolve too (config-source inspection has no
   * user and resolves at tenant scope). Falls back to the YAML base allowlists when no resolver
   * is injected or the resolver fails, so a transient lookup error fails to the operator's
   * baseline rather than disabling the allowlist.
   */
  public async resolveAllowlists(ctx?: MCPAllowlistContext): Promise<{
    allowedDomains?: string[] | null;
    allowedAddresses?: string[] | null;
    useSSRFProtection: boolean;
    mcpApps: TMCPAppsPolicy;
  }> {
    let allowedDomains = this.allowedDomains;
    let allowedAddresses = this.allowedAddresses;
    let mcpApps = this.getMCPAppsPolicy();
    if (this.allowlistResolver) {
      try {
        const resolved = await this.allowlistResolver(ctx);
        allowedDomains = resolved.allowedDomains;
        allowedAddresses = resolved.allowedAddresses;
        mcpApps = resolved.mcpApps;
      } catch {
        logger.warn(
          '[MCPServersRegistry] Allowlist resolver failed; falling back to YAML base allowlists and disabling apps',
        );
        // Allowlists fall back to the operator baseline, but apps fail CLOSED: a scope that disabled
        // them would otherwise get inline app HTML persisted and rendered, and the gated endpoints
        // cannot retract HTML that already reached the transcript.
        mcpApps = DEFAULT_MCP_APPS_POLICY;
      }
    }
    return {
      allowedDomains,
      allowedAddresses,
      useSSRFProtection: true,
      mcpApps,
    };
  }

  /**
   * Resolves an App validation target from configuration already admitted and cached by the host.
   * This path never initializes, reinspects, recovers, or connects to an MCP server. A config-tier
   * entry that is absent or failed therefore stays unavailable instead of silently rebinding a
   * persisted App to a same-name base server.
   */
  public async resolveCachedAppServerConfig({
    serverName,
    userId,
    role,
    mcpConfig,
    allowedDomains,
    allowedAddresses,
  }: {
    serverName: string;
    userId: string;
    role?: string;
    mcpConfig: Record<string, t.MCPOptions>;
    allowedDomains?: string[] | null;
    allowedAddresses?: string[] | null;
  }): Promise<t.MCPConnectionTarget | undefined> {
    // Validation concerns exactly one persisted binding. Avoid the all-server path here: besides
    // doing unrelated ACL/decryption work, one slow or malformed server can otherwise prevent an
    // independent inline App from ever reaching its sandbox. getServerConfig applies the same
    // YAML-over-user precedence with an ACL-aware, per-server DB fallback, and withholds a server
    // the principal's own resolution hides.
    const base = await this.getServerConfig(serverName, userId, undefined, role);
    /** The admitted config may have been read leniently, so it can only narrow, never widen. */
    if (base && !isUserSourced(base) && this.getHiddenServerNames(mcpConfig).has(serverName)) {
      return undefined;
    }
    const rawConfig = mcpConfig[serverName];
    let selectedConfig = base;

    if (rawConfig && base?.source !== 'user' && !isProcessMCPServerConfig(base)) {
      const yamlSnapshot = await this.cacheConfigsRepo.getAll();
      if (!this.isUnmodifiedYamlServer(yamlSnapshot, serverName, rawConfig)) {
        const cached = await this.configCacheRepo.get(
          this.configCacheKey(serverName, this.markStoredProxy(serverName, rawConfig), {
            allowedDomains,
            allowedAddresses,
          }),
        );
        if (!cached || cached.inspectionFailed) {
          return undefined;
        }
        selectedConfig = base ? { ...cached, source: overlaySource(base, cached) } : cached;
      }
    }

    if (!selectedConfig || selectedConfig.inspectionFailed) {
      return undefined;
    }
    return {
      serverConfig: selectedConfig,
      connectionOwner: (await this.isAppServerConfig(serverName, selectedConfig))
        ? 'operator'
        : 'principal',
    };
  }

  /**
   * Returns the config for a single server, mirroring the precedence used by
   * getAllServerConfigs so list views and single-server lookups agree on
   * the same name:
   *   1. user-tier base entry wins absolutely over a config-tier candidate
   *   2. process-backed base entries win absolutely over a config-tier candidate
   *   3. failed candidates follow the fallback rules in overlayCandidate,
   *      unless the candidate takes away a librechat.yaml value; then it stands
   *   4. healthy candidate overlays its fields onto the base, preserving the
   *      base entry's source tag so downstream recovery routes correctly
   *   5. with no base, the candidate is returned as-is (config-only server)
   *
   * readThroughCache memoizes only the global YAML/DB lookup; the per-call
   * configServers candidate is tenant-scoped and is never cached, so a
   * failed stub from one tenant can never satisfy a no-userId lookup from
   * another.
   *
   * A principal-scoped lookup (with `userId`) returns nothing for a librechat.yaml
   * server that principal's config hides; see {@link t.MCPServerLookupOptions}. The
   * hidden set is applied after the read cache, which is keyed by user and role only,
   * never by group.
   */
  public async getServerConfig(
    serverName: string,
    userId?: string,
    configServers?: Record<string, t.ParsedServerConfig>,
    role?: string,
    options?: t.MCPServerLookupOptions,
  ): Promise<t.ParsedServerConfig | undefined> {
    const candidate = configServers?.[serverName];
    const [base, hidden] = await Promise.all([
      this.readBaseServerConfig(serverName, userId, role),
      this.getLookupHiddenServerNames(userId, role, options, serverName),
    ]);

    if (hidden?.has(serverName) && !(base && isUserSourced(base))) return undefined;
    if (!candidate) return base;
    if (base?.source === 'user') return base;
    if (isProcessMCPServerConfig(base)) return base;
    return base ? this.overlayCandidate(serverName, base, candidate) : candidate;
  }

  /**
   * Reads the database-stored server config for this name directly, without consulting
   * configuration-file, config-override, or plugin entries. The caller must have already
   * authorized the request for this server.
   */
  public async getStoredServerConfig(
    serverName: string,
  ): Promise<t.ParsedServerConfig | undefined> {
    return this.dbConfigsRepo.getByName(serverName);
  }

  /**
   * Reads the database-stored server config for this id directly, without consulting
   * configuration-file, config-override, or plugin entries. The caller must have already
   * authorized the request for this server.
   */
  public async getStoredServerConfigById(id: string): Promise<t.ParsedServerConfig | undefined> {
    return this.dbConfigsRepo.getById(id);
  }

  /** Whether this process can use what the leader stored for librechat.yaml's servers. */
  public async isReadable(): Promise<boolean> {
    return (await this.cacheConfigsRepo.isReadable?.()) ?? true;
  }

  /** The web process inspects and stores the result, which this run then has to read. */
  private async inspectThroughWeb(serverName?: string): Promise<void> {
    await getRunSecrets()?.servers?.inspect(serverName);
    this.runReads.forget();
    this.runReadsAll.forget();
  }

  /** The YAML entry for a name, else the principal's DB entry, through the per-server read cache. */
  private async readBaseServerConfig(
    serverName: string,
    userId?: string,
    role?: string,
  ): Promise<t.ParsedServerConfig | undefined> {
    const cacheKey = this.getReadThroughCacheKey(serverName, userId, role);
    const find = async () =>
      (await this.cacheConfigsRepo.get(serverName)) ??
      (await this.dbConfigsRepo.get(serverName, userId, role)) ??
      (await this.getAddedServers(userId, role, serverName))[serverName];
    if (this.sealed) {
      return this.runReads.read(cacheKey, find);
    }
    const cached = await this.readThroughCache.getEntry(cacheKey);
    if (cached.hit) {
      return cached.value;
    }
    const base = await find();
    await this.readThroughCache.set(cacheKey, base, cached.fill);
    return base;
  }

  /** Returns whether an effective config exactly matches the operator-owned base config. */
  public async isAppServerConfig(
    serverName: string,
    effectiveConfig: t.ParsedServerConfig,
  ): Promise<boolean> {
    const baseConfig = await this.getServerConfig(serverName);
    /** Who conveys a server differs per user and says nothing about who owns its connection. */
    const { conveyedBy: _agents, ...config } = effectiveConfig;
    return baseConfig != null && deepEqual(baseConfig, config);
  }

  /**
   * Returns the full server config map after merging YAML cache, Config-tier overrides,
   * and User-DB entries.
   *
   * Precedence (lowest to highest): YAML cache > Config-tier overrides > User DB.
   * Three guards keep the merge safe:
   *   1. A failed override can leave a healthy base in place only where it would not discard
   *      tenant policy (see `overlayCandidate`).
   *   2. User-DB entries (`source: 'user'`) are never replaced by Config-tier overlays.
   *   3. Process-backed base entries are never replaced by Config-tier overlays.
   * On a successful overlay the base entry's `source` field is preserved so downstream
   * recovery logic routes to the correct storage location — except a `'plugin'` base,
   * whose no-resolve provenance must not transfer to the operator override (see
   * `overlaySource`).
   *
   * A principal-scoped call (with `userId`) then drops the librechat.yaml servers
   * that principal's config hides. The filtered map is built
   * per call and never cached: the read caches are keyed by user and role, while
   * hiding also follows group membership.
   */
  public async getAllServerConfigs(
    userId?: string,
    configServers?: Record<string, t.ParsedServerConfig>,
    role?: string,
    options?: t.MCPServerLookupOptions,
  ): Promise<Record<string, t.ParsedServerConfig>> {
    const [configs, hidden] = await Promise.all([
      this.mergeServerConfigs(userId, configServers, role),
      this.getLookupHiddenServerNames(userId, role, options),
    ]);
    return hidden?.size ? omitHiddenServers(configs, hidden) : configs;
  }

  private async mergeServerConfigs(
    userId?: string,
    configServers?: Record<string, t.ParsedServerConfig>,
    role?: string,
  ): Promise<Record<string, t.ParsedServerConfig>> {
    if (configServers == null || !Object.keys(configServers).length) {
      return this.getBaseServerConfigs(userId, role);
    }
    const base = await this.getBaseServerConfigs(userId, role);
    const result: Record<string, t.ParsedServerConfig> = { ...base };
    for (const [name, override] of Object.entries(configServers)) {
      if (result[name]?.source === 'user') {
        logger.debug('[MCP][config] Admin override shadowed by user-tier entry');
        continue;
      }
      if (isProcessMCPServerConfig(result[name])) {
        logger.debug(`[MCP][config][${name}] Admin override shadowed by process-backed entry`);
        continue;
      }
      const baseEntry = result[name];
      result[name] = baseEntry ? this.overlayCandidate(name, baseEntry, override) : override;
    }
    return result;
  }

  /**
   * The entry a config-tier candidate leaves for a name that has a base entry. A healthy
   * candidate overlays the base and takes its source tag. While the split host is missing a usable
   * override, keep the server unavailable. In the web process, a failed override may fall back only
   * if it neither changes the tool filter nor removes a value from librechat.yaml.
   */
  private overlayCandidate(
    serverName: string,
    base: t.ParsedServerConfig,
    candidate: t.ParsedServerConfig,
  ): t.ParsedServerConfig {
    if (!candidate.inspectionFailed) {
      return { ...candidate, source: overlaySource(base, candidate) };
    }
    const yamlOptions = base.source === 'yaml' ? this.yamlServerOptions.get(serverName) : undefined;
    const changesToolFilter =
      candidate.toolFilter != null && !deepEqual(candidate.toolFilter, base.toolFilter);
    return this.sealed ||
      changesToolFilter ||
      (yamlOptions && dropsYamlValues(yamlOptions, candidate))
      ? candidate
      : base;
  }

  /**
   * Returns YAML + user-DB server configs, cached via `readThroughCacheAll`.
   * YAML wins on name collisions so a user-created server cannot hide global config.
   * Always called by `getAllServerConfigs` so the DB query is amortized across
   * requests within the TTL window regardless of whether `configServers` is present.
   */
  private async getBaseServerConfigs(
    userId?: string,
    role?: string,
  ): Promise<Record<string, t.ParsedServerConfig>> {
    /** Tenant-scoped (also covering the single-flight map): the DB read behind
     *  a miss is filtered by the active tenant, so entries and in-flight
     *  builds must partition the same way. */
    // DB visibility depends on both user and role. Keep the role in the cache and
    // single-flight identity so a role change cannot reuse the previous ACL result.
    const cacheKey = scopedCacheKey(`${userId ?? '__no_user__'}::role:${role ?? '__no_role__'}`);
    if (this.sealed) {
      return this.runReadsAll.read(cacheKey, () =>
        this.fetchBaseServerConfigs(cacheKey, userId, role),
      );
    }

    const cached = await this.readThroughCacheAll.get(cacheKey);
    if (cached.hit) {
      return cached.value ?? {};
    }

    const fill = cached.fill;
    if (fill?.generation == null) {
      return this.fetchBaseServerConfigs(cacheKey, userId, role, fill);
    }

    const pending = this.pendingGetAllPromises.get(cacheKey);
    if (pending?.generation === fill.generation) {
      return pending.promise;
    }

    const fetchPromise = this.fetchBaseServerConfigs(cacheKey, userId, role, fill);
    const pendingFill = { generation: fill.generation, promise: fetchPromise };
    this.pendingGetAllPromises.set(cacheKey, pendingFill);

    try {
      return await fetchPromise;
    } finally {
      if (this.pendingGetAllPromises.get(cacheKey) === pendingFill) {
        this.pendingGetAllPromises.delete(cacheKey);
      }
    }
  }

  private async fetchBaseServerConfigs(
    cacheKey: string,
    userId?: string,
    role?: string,
    fill?: FillToken,
  ): Promise<Record<string, t.ParsedServerConfig>> {
    const [dbConfigs, yamlConfigs, addedConfigs] = await Promise.all([
      this.dbConfigsRepo.getAll(userId, role),
      this.cacheConfigsRepo.getAll(),
      this.getAddedServers(userId, role),
    ]);

    this.warnOnOperatorManagedNameCollisions(yamlConfigs, dbConfigs, 'YAML');

    const result = { ...addedConfigs, ...dbConfigs, ...yamlConfigs };

    await this.readThroughCacheAll.set(cacheKey, result, fill);
    return result;
  }

  /**
   * The servers a person has beside the stored ones, or the one with this name. What the inspection
   * finds is shared by all who have the same server, and holds nothing of any of them. One that
   * could not be reached is tried again without holding up the request.
   */
  private async getAddedServers(
    userId?: string,
    role?: string,
    only?: string,
  ): Promise<Record<string, t.ParsedServerConfig>> {
    if (!userId || !this.findAddedServers) {
      return {};
    }
    const found = Object.entries(await this.findAddedServers({ userId, role, name: only })).filter(
      ([name]) => only === undefined || name === only,
    );
    if (found.length === 0) {
      return {};
    }
    const { allowedDomains, allowedAddresses } = await this.resolveAllowlists({ userId, role });
    const allowlists = { allowedDomains, allowedAddresses };
    const servers = await Promise.all(
      found.map(async ([name, added]): Promise<[string, t.ParsedServerConfig]> => {
        const { config, reach } = splitReach(added);
        const inspected = this.ensureSingleConfigServer(
          name,
          config,
          allowlists,
          undefined,
          'user',
        );
        const known = await this.configCacheRepo.get(this.configCacheKey(name, config, allowlists));
        if (known) {
          inspected.catch(() => logger.error('[MCP][added] Unexpected initialization error'));
          return [name, { ...known, ...reach }];
        }
        const parsed = await inspected.catch(() => undefined);
        return [name, { ...(parsed ?? { ...config, inspectionFailed: true }), ...reach }];
      }),
    );
    return Object.fromEntries(servers);
  }

  /** Drops the read views of everybody here after the servers of some of them changed. */
  public async invalidateAddedServers(): Promise<void> {
    await Promise.all([this.readThroughCache.clear(), this.readThroughCacheAll.invalidateAll()]);
  }

  /**
   * Stores a minimal config stub so the server remains "known" to the registry
   * even when inspection fails at startup. This enables reinitialize to recover.
   */
  public async addServerStub(
    serverName: string,
    config: t.MCPOptions,
    storageLocation: 'CACHE',
    userId?: string,
  ): Promise<t.AddServerResult> {
    const configRepo = this.getConfigRepository(storageLocation);
    const stubConfig: t.ParsedServerConfig = {
      ...config,
      inspectionFailed: true,
      source: resolveServerSource(config, 'yaml'),
    };
    const result = await configRepo.add(serverName, stubConfig, userId);
    await this.invalidateServerReadCaches(result.serverName, userId, 'CACHE');
    this.resetYamlServerNamesMemo();
    return result;
  }

  /**
   * Inspects and stores the server a marketplace listing materializes, with no owner (see
   * `ServerConfigsDB.addForListing`). The domain allowlists and the inspection are the ones every
   * user-created server goes through.
   */
  public async addListingServer(
    config: t.MCPOptions,
    authorId: string,
    listingId: string,
    reservedServerNames?: Iterable<string>,
  ): Promise<t.AddServerResult> {
    /** Inspection is keyed by name (circuit breakers, cooldowns): one key per listing. */
    return this.addServer(
      `listing-${listingId}`,
      config,
      'DB',
      authorId,
      reservedServerNames,
      listingId,
    );
  }

  public async addServer(
    serverName: string,
    config: t.MCPOptions,
    storageLocation: 'CACHE' | 'DB',
    userId?: string,
    reservedServerNames?: Iterable<string>,
    listingId?: string,
  ): Promise<t.AddServerResult> {
    const configRepo = this.getConfigRepository(storageLocation);
    const source = resolveServerSource(config, storageLocation === 'CACHE' ? 'yaml' : 'user');
    const configForInspection = { ...config, source } as t.ParsedServerConfig;
    const { allowedDomains, allowedAddresses } = await this.resolveAllowlists({ userId });
    let parsedConfig: t.ParsedServerConfig;
    try {
      parsedConfig = await this.inspect(serverName, configForInspection, {
        allowedDomains,
        allowedAddresses,
      });
    } catch (error) {
      logger.error(`[MCPServersRegistry] Failed to inspect server "${serverName}":`, error);
      if (isMCPDomainNotAllowedError(error)) {
        throw error;
      }
      throw new MCPInspectionFailedError(serverName, error as Error);
    }
    const tagged = {
      ...parsedConfig,
      source,
    };
    let result: t.AddServerResult;
    try {
      if (storageLocation !== 'DB') {
        result = await configRepo.add(serverName, tagged, userId);
      } else {
        const reserved = await this.getOperatorManagedServerNames(reservedServerNames);
        result =
          listingId && userId
            ? await this.dbConfigsRepo.addForListing(tagged, userId, listingId, reserved)
            : await this.dbConfigsRepo.add(serverName, tagged, userId, reserved);
      }
    } catch (error) {
      await this.invalidateAfterCommittedFailure(error, serverName, userId, storageLocation);
      throw error;
    }
    await this.invalidateCommitted(result, () =>
      this.invalidateServerReadCaches(result.serverName, userId, storageLocation),
    );
    if (storageLocation === 'CACHE') {
      this.resetYamlServerNamesMemo();
    }
    return result;
  }

  /**
   * A repository step after a committed write failed (for example permission bookkeeping),
   * so the stored config changed even though the call rejects: refresh the read caches
   * best-effort before the failure propagates, or they would keep serving the old state.
   */
  private async invalidateAfterCommittedFailure(
    error: unknown,
    serverName: string,
    userId: string | undefined,
    storageLocation: 'CACHE' | 'DB',
  ): Promise<void> {
    if (!(error instanceof MCPCommittedWriteError)) {
      return;
    }
    const committed = error.committed as t.AddServerResult | undefined;
    await this.invalidateServerReadCaches(
      committed?.serverName ?? serverName,
      userId,
      storageLocation,
    ).catch((invalidationError) =>
      logger.error(
        '[MCPServersRegistry] cache invalidation failed after a committed write error:',
        getSafeErrorMetadata(invalidationError),
      ),
    );
  }

  /**
   * Runs the cache invalidation that follows a committed write. A failure is rethrown as
   * `MCPCommittedWriteError` carrying what was persisted, so the caller can record
   * the committed change instead of mistaking it for a write that never happened.
   */
  private async invalidateCommitted<T>(
    committed: T | undefined,
    invalidate: () => Promise<void>,
  ): Promise<void> {
    try {
      await invalidate();
    } catch (error) {
      throw new MCPCommittedWriteError(committed, error);
    }
  }

  /**
   * Backfills the inspector-derived `resolvedInstructions` for a server whose
   * operator explicitly deferred startup inspection. An enabled
   * `serverInstructions` declaration has no fetched text to resolve in that
   * case. Identity- or request-scoped servers are deliberately rejected:
   * their live instructions cannot safely be stored in a shared config.
   *
   * First write wins: once the stored entry carries any text, later calls are
   * no-ops. Without this, identities racing the first backfill under stale
   * config snapshots would churn the shared copy and rotate the global read
   * caches on every divergence.
   *
   * YAML-tier servers only. Config-overlay servers are cached under
   * config-hash keys and cannot be addressed by name here; DB-backed user
   * servers need an identity-preserving write through mongoose timestamps and
   * the credential-sanitization pipeline, which is its own change. Both are
   * left untouched. An overlaid effective config carries its base's `'yaml'`
   * source tag (`overlaySource`), so `connectedConfig` — the config the
   * delivering connection was actually created from — is compared against the
   * stored entry on every admin-configurable field: text fetched from an
   * overridden endpoint must never be stored as the shared base's.
   *
   * The entry's `updatedAt` is deliberately preserved (the storage `patch`
   * contract): the config identity did not change, and bumping it would mark
   * every live connection for this server stale.
   *
   * @returns true when a stored config was updated.
   */
  public async setResolvedInstructions(
    serverName: string,
    instructions: string,
    userId?: string,
    connectedConfig?: t.ParsedServerConfig,
  ): Promise<boolean> {
    if (!this.cacheConfigsRepo.patch) {
      return false;
    }
    const yamlEntry = await this.cacheConfigsRepo.get(serverName);
    if (
      !yamlEntry ||
      yamlEntry.resolvedInstructions != null ||
      !canBackfillSharedServerInstructions(yamlEntry)
    ) {
      return false;
    }
    if (connectedConfig && !matchesAdminConfigurableFields(yamlEntry, connectedConfig)) {
      logger.debug(
        `[MCPServersRegistry][${serverName}] Connection config differs from the stored YAML entry (config-tier override or stale snapshot); not storing its instructions`,
      );
      return false;
    }
    /** The identity comparison above ran against a snapshot that can lag by the
     *  registry cache TTL; passing the validated entry's `updatedAt` makes the
     *  store-side patch a compare-and-set, so instructions never land on an
     *  entry another replica replaced in between. */
    const patched = await this.cacheConfigsRepo.patch(
      serverName,
      { resolvedInstructions: instructions },
      yamlEntry.updatedAt,
    );
    if (!patched) {
      return false;
    }
    await this.invalidateServerReadCaches(serverName, userId, 'CACHE');
    return true;
  }

  /**
   * Resolves a config that failed inspection to the config a connection should be made with.
   *
   * Once the server is reachable this is the stored, inspected config — whether this call
   * recovered it or a concurrent request did, on this replica or another — so a caller that
   * read the stub connects with what inspection found rather than the stub. Resolves undefined
   * while the server is still unreachable. Config-tier stubs are left to `ensureConfigServers`,
   * which retries them on its own schedule. A server from a plugin is tried again only where the
   * person asked for it: a chat has it without having chosen it, and does not wait for it.
   */
  public async recoverServerConfig(
    serverName: string,
    config: t.ParsedServerConfig,
    userId?: string,
    { isAsked = false, role }: { isAsked?: boolean; role?: string } = {},
  ): Promise<t.ParsedServerConfig | undefined> {
    if (!config.inspectionFailed) {
      return config;
    }
    if (config.source === 'config') {
      logger.info(
        '[MCPServersRegistry] Config-source server inspection failed; retry handled by config cache',
      );
      return undefined;
    }
    if (config.pluginId) {
      return this.recoverAddedServer(serverName, isAsked, userId, role);
    }
    const storage = isUserSourced(config) ? 'DB' : 'CACHE';
    try {
      if (this.sealed) {
        await this.inspectThroughWeb(serverName);
        const configRepo = this.getConfigRepository(storage);
        const found = await this.getReinspectionEntry({
          configRepo,
          serverName,
          storageLocation: storage,
          userId,
        });
        return found.inspectionFailed ? undefined : found;
      }
      const result = await this.reinspectServer(serverName, storage, userId);
      return result.config;
    } catch {
      logger.info('[MCPServersRegistry] Server is still unreachable after reinspection');
      return undefined;
    }
  }

  /** The inspected config of a server that is no row of the database, once there is one. */
  private async recoverAddedServer(
    serverName: string,
    isAsked: boolean,
    userId?: string,
    role?: string,
  ): Promise<t.ParsedServerConfig | undefined> {
    const servers = userId
      ? await this.findAddedServers?.({ userId, role, name: serverName })
      : undefined;
    const added = servers?.[serverName];
    if (!added) {
      return undefined;
    }
    const { config, reach } = splitReach(added);
    const { allowedDomains, allowedAddresses } = await this.resolveAllowlists({ userId, role });
    const allowlists = { allowedDomains, allowedAddresses };
    const found = isAsked
      ? await this.ensureSingleConfigServer(serverName, config, allowlists, undefined, 'user', 0)
      : await this.configCacheRepo.get(this.configCacheKey(serverName, config, allowlists));
    if (!found || found.inspectionFailed) {
      return undefined;
    }
    await this.invalidateAddedServers();
    return { ...found, ...reach };
  }

  /**
   * Re-inspects a server whose stored config failed inspection and replaces that stub with the
   * inspected config.
   *
   * Inspection is a network round trip, and every caller that read the stub before a recovery
   * was written would otherwise inspect and write again. Each write bumps `updatedAt`, which
   * marks connections made after the previous write stale, so a caller already holding one
   * reads an empty tool list. Callers in this process that read the same stub and are judged
   * against the same allowlists therefore share one inspection and one write, and the write
   * replaces only the stub that was inspected, so a replica that lost the race writes nothing.
   *
   * Every decision reads the entry past the store's process-local snapshot. An entry that is no
   * longer failed was already recovered and resolves to the stored config without another
   * inspection, including when that recovery is found only after this call's own inspection
   * failed. A stub that a registry re-initialization replaced while it was inspected resolves
   * through an inspection of the newer stub. A server that is still unreachable rejects with
   * `MCPInspectionFailedError`; an allowlist rejection is rethrown as is.
   */
  public async reinspectServer(
    serverName: string,
    storageLocation: 'CACHE' | 'DB',
    userId?: string,
  ): Promise<t.AddServerResult> {
    const target: ReinspectionTarget = {
      configRepo: this.getConfigRepository(storageLocation),
      serverName,
      storageLocation,
      userId,
    };
    const { allowedDomains, allowedAddresses } = await this.resolveAllowlists({ userId });
    const entry = await this.getReinspectionEntry(target);
    if (!entry.inspectionFailed) {
      return { serverName, config: entry };
    }
    return this.joinReinspection(target, { allowedDomains, allowedAddresses }, entry);
  }

  /**
   * Shares one inspection and write of `stub` among callers judged against the same allowlists.
   * A flight settling against another stub passes its own key as `waiter` and joins that stub's
   * flight, unless the flight already waits on the waiter; then the waiter inspects it itself.
   */
  private async joinReinspection(
    target: ReinspectionTarget,
    allowlists: ResolvedMCPAllowlists,
    stub: t.ParsedServerConfig,
    waiter?: string,
  ): Promise<t.AddServerResult> {
    const key = this.reinspectionKey(target, allowlists, stub);
    if (waiter != null && this.waitsOn(key, waiter)) {
      return this.reinspectStub(target, allowlists, stub, waiter);
    }
    const pending = this.pendingReinspections.get(key);
    const reinspection = pending ?? this.reinspectStub(target, allowlists, stub, key);
    if (!pending) {
      this.pendingReinspections.set(key, reinspection);
    }
    if (waiter != null) {
      this.reinspectionWaits.set(waiter, key);
    }
    try {
      return await reinspection;
    } finally {
      if (waiter != null && this.reinspectionWaits.get(waiter) === key) {
        this.reinspectionWaits.delete(waiter);
      }
      if (!pending && this.pendingReinspections.get(key) === reinspection) {
        this.pendingReinspections.delete(key);
      }
    }
  }

  /** Whether the flight for `key` is `waiter` or waits on it, directly or through other flights. */
  private waitsOn(key: string, waiter: string): boolean {
    for (
      let next: string | undefined = key;
      next != null;
      next = this.reinspectionWaits.get(next)
    ) {
      if (next === waiter) {
        return true;
      }
    }
    return false;
  }

  private async reinspectStub(
    target: ReinspectionTarget,
    allowlists: ResolvedMCPAllowlists,
    stub: t.ParsedServerConfig,
    flightKey: string,
  ): Promise<t.AddServerResult> {
    const { serverName, storageLocation, userId } = target;
    const { inspectionFailed: _, ...configForInspection } = stub;
    let parsedConfig: t.ParsedServerConfig;
    try {
      parsedConfig = await this.inspect(serverName, configForInspection, allowlists);
    } catch (error) {
      logger.error('[MCPServersRegistry] Server reinspection failed');
      if (isMCPDomainNotAllowedError(error)) {
        throw error;
      }
      return this.resolveStoredEntry(
        target,
        allowlists,
        stub,
        flightKey,
        new MCPInspectionFailedError(serverName, error as Error),
      );
    }

    const stored = await this.replaceStub(target, stub, parsedConfig);
    if (stored) {
      await this.invalidateServerReadCaches(serverName, userId, storageLocation);
      return { serverName, config: stored };
    }
    return this.resolveStoredEntry(
      target,
      allowlists,
      stub,
      flightKey,
      new MCPInspectionFailedError(
        serverName,
        new Error('Storage did not replace the inspected stub'),
      ),
    );
  }

  /**
   * Settles a reinspection whose own inspection did not replace `stub` against the entry stored
   * now. A recovery another writer stored is the outcome, and this replica's read caches drop
   * the stub they may still memoize from before it. A different stub from a registry
   * re-initialization is settled through its own flight, which this one joins when another
   * request already started it. A stub still in place rejects with `failure`.
   */
  private async resolveStoredEntry(
    target: ReinspectionTarget,
    allowlists: ResolvedMCPAllowlists,
    stub: t.ParsedServerConfig,
    flightKey: string,
    failure: MCPInspectionFailedError,
  ): Promise<t.AddServerResult> {
    const { serverName, storageLocation, userId } = target;
    const current = await this.getReinspectionEntry(target);
    if (!current.inspectionFailed) {
      await this.invalidateServerReadCaches(serverName, userId, storageLocation);
      return { serverName, config: current };
    }
    if (current.updatedAt === stub.updatedAt) {
      throw failure;
    }
    return this.joinReinspection(target, allowlists, current, flightKey);
  }

  private async getReinspectionEntry({
    configRepo,
    serverName,
    storageLocation,
    userId,
  }: ReinspectionTarget): Promise<t.ParsedServerConfig> {
    const entry = configRepo.getCurrent
      ? await configRepo.getCurrent(serverName, userId)
      : await configRepo.get(serverName, userId);
    if (!entry) {
      throw new Error(`Server "${serverName}" not found in ${storageLocation} for reinspection.`);
    }
    return entry;
  }

  /** Writes an inspected config over the stub it came from; undefined when another writer
   *  replaced the stub first. DB storage holds no startup stubs, so it keeps a plain update. */
  private async replaceStub(
    { configRepo, serverName, userId }: ReinspectionTarget,
    stub: t.ParsedServerConfig,
    parsedConfig: t.ParsedServerConfig,
  ): Promise<t.ParsedServerConfig | undefined> {
    if (configRepo.replaceStub) {
      return configRepo.replaceStub(serverName, parsedConfig, stub.updatedAt);
    }
    const updatedConfig = { ...parsedConfig, updatedAt: Date.now() };
    await configRepo.update(serverName, updatedConfig, userId);
    return updatedConfig;
  }

  /**
   * Identity of a reinspection: the stored stub it inspects — a DB entry is visible per user and
   * tenant — and the allowlists it is judged against, so neither a user's DB visibility nor a
   * tenant's allowlist decision reaches another caller through a shared inspection, and a newer
   * stub is never answered by an inspection of the one it replaced.
   */
  private reinspectionKey(
    { serverName, storageLocation, userId }: ReinspectionTarget,
    allowlists: ResolvedMCPAllowlists,
    stub: t.ParsedServerConfig,
  ): string {
    return JSON.stringify([
      storageLocation,
      storageLocation === 'DB' ? this.getReadThroughCacheKey(serverName, userId) : serverName,
      stub.updatedAt ?? null,
      allowlists.allowedDomains ?? null,
      allowlists.allowedAddresses ?? null,
    ]);
  }

  /**
   * Inspects an update without mutating its backing repository. Callers that must
   * coordinate an external fence with persistence can prepare first, fence, and
   * then commit the returned config. For DB-backed servers, the caller must have
   * already authorized the update.
   */
  public async inspectServerUpdate(
    serverName: string,
    config: t.MCPOptions,
    storageLocation: 'CACHE' | 'DB',
    userId?: string,
  ): Promise<t.ParsedServerConfig> {
    const configRepo = this.getConfigRepository(storageLocation);
    const source = resolveServerSource(config, storageLocation === 'CACHE' ? 'yaml' : 'user');

    // Merge an equivalent update's existing admin API key for inspection.
    let configForInspection = { ...config };
    if (config.apiKey?.source === 'admin' && !config.apiKey?.key) {
      const existingConfig =
        storageLocation === 'DB'
          ? await this.dbConfigsRepo.getByName(serverName)
          : await configRepo.get(serverName, userId);
      if (existingConfig?.apiKey?.key) {
        requireApiKeyReentryForRebinding(existingConfig, config);
        configForInspection = {
          ...configForInspection,
          apiKey: {
            ...configForInspection.apiKey!,
            key: existingConfig.apiKey.key,
          },
        };
      }
    }

    const { allowedDomains, allowedAddresses } = await this.resolveAllowlists({ userId });
    let parsedConfig: t.ParsedServerConfig;
    try {
      parsedConfig = await this.inspect(
        serverName,
        { ...configForInspection, source } as t.ParsedServerConfig,
        { allowedDomains, allowedAddresses },
      );
    } catch (error) {
      logger.error(`[MCPServersRegistry] Failed to inspect server "${serverName}":`, error);
      if (isMCPDomainNotAllowedError(error)) {
        throw error;
      }
      throw new MCPInspectionFailedError(serverName, error as Error);
    }
    return parsedConfig;
  }

  /** Persists a previously inspected update without opening a second MCP connection. */
  public async commitServerUpdate(
    serverName: string,
    parsedConfig: t.ParsedServerConfig,
    storageLocation: 'CACHE' | 'DB',
    userId?: string,
  ): Promise<t.ParsedServerConfig> {
    const configRepo = this.getConfigRepository(storageLocation);
    const persisted = (await configRepo.update(serverName, parsedConfig, userId)) ?? parsedConfig;
    await this.invalidateCommitted(persisted, () =>
      this.invalidateServerReadCaches(serverName, userId, storageLocation),
    );
    return persisted;
  }

  public async commitDBServerUpdate(
    serverName: string,
    parsedConfig: t.ParsedServerConfig,
    userId: string,
  ): Promise<{ previous: t.ParsedServerConfig; next: t.ParsedServerConfig }> {
    const change = await this.dbConfigsRepo.updateWithPrevious(serverName, parsedConfig, userId);
    await this.invalidateCommitted(change, () =>
      this.invalidateServerReadCaches(serverName, userId, 'DB'),
    );
    return change;
  }

  public async updateServer(
    serverName: string,
    config: t.MCPOptions,
    storageLocation: 'CACHE' | 'DB',
    userId?: string,
  ): Promise<t.ParsedServerConfig> {
    const parsedConfig = await this.inspectServerUpdate(
      serverName,
      config,
      storageLocation,
      userId,
    );
    return await this.commitServerUpdate(serverName, parsedConfig, storageLocation, userId);
  }

  /**
   * Ensures that config-source MCP servers (from admin Config overrides) are initialized.
   * Identifies servers in `resolvedMcpConfig` that are not from YAML, lazily initializes
   * any not yet in the config cache, and returns their parsed configs.
   *
   * Config cache keys are scoped by a hash of the raw config to prevent cross-tenant
   * cache poisoning when two tenants define a server with the same name but different configs.
   */
  public async ensureConfigServers(
    resolvedMcpConfig: Record<string, t.MCPOptions>,
    limit: <T>(task: () => Promise<T>) => Promise<T> = (task) => task(),
  ): Promise<Record<string, t.ParsedServerConfig>> {
    if (!resolvedMcpConfig || Object.keys(resolvedMcpConfig).length === 0) {
      return {};
    }

    const result: Record<string, t.ParsedServerConfig> = {};

    // Config-source servers are admin-defined with no acting user; resolve the effective
    // allowlists once at tenant scope and fold them into each config-cache key so a tenant
    // whose allowlist rejects a URL cannot poison the shared key for a tenant that allows it.
    const { allowedDomains, allowedAddresses } = await this.resolveAllowlists();
    const allowlists: ResolvedMCPAllowlists = { allowedDomains, allowedAddresses };

    /** Single snapshot of the YAML cache for the whole pass: in the Redis aggregate-key backend, every per-name get() reads and deserializes the full map, so N concurrent per-server lookups would issue N full-map reads. The snapshot also keeps the unchanged-YAML comparison consistent against one view of YAML across all entries. */
    const yamlSnapshot = await this.cacheConfigsRepo.getAll();

    await Promise.all(
      Object.entries(resolvedMcpConfig).map(async ([serverName, rawConfig]) => {
        if (this.isUnmodifiedYamlServer(yamlSnapshot, serverName, rawConfig)) {
          return;
        }
        const config = this.markStoredProxy(serverName, rawConfig);
        let parsed: t.ParsedServerConfig | undefined;
        try {
          parsed = await this.ensureSingleConfigServer(serverName, config, allowlists, limit);
        } catch {
          logger.error('[MCPServersRegistry][ensureConfigServers] Unexpected initialization error');
        }
        // Omitting a failed override would expose the broader YAML server to this request.
        result[serverName] = parsed ?? { ...config, source: 'config', inspectionFailed: true };
      }),
    );

    return result;
  }

  /**
   * Tags a config whose `proxy` librechat.yaml does not set for this server, so the connection
   * checks the proxy's address. A tag the stored config brings along is never trusted.
   */
  public markStoredProxy(serverName: string, rawConfig: t.MCPOptions): t.ParsedServerConfig {
    const { storedProxy: _, ...config }: t.ParsedServerConfig = rawConfig;
    const operator = this.yamlServerOptions.get(serverName);
    const own = operator && 'proxy' in operator ? operator.proxy : undefined;
    const stored = 'proxy' in config && config.proxy != null && config.proxy !== own;
    return stored ? { ...config, storedProxy: true } : config;
  }

  /**
   * Returns true when `rawConfig` matches the YAML cache entry for this server
   * on every admin-configurable field, so an unmodified YAML-defined server
   * can skip lazy-init and avoid being re-inspected or shadowed in the
   * config tier.
   *
   * `rawConfig` is the resolved, pre-inspection config, while the cached entry
   * carries fields the inspector derived (such as `requiresOAuth`). A field the
   * resolved config lacks is therefore unmodified only when librechat.yaml did
   * not set it either; one librechat.yaml set was removed by a tombstone. Set
   * fields are compared with the cached entry, so restating a derived value is
   * still no change.
   */
  private isUnmodifiedYamlServer(
    yamlSnapshot: Record<string, t.ParsedServerConfig>,
    serverName: string,
    rawConfig: t.MCPOptions,
  ): boolean {
    const yamlEntry = yamlSnapshot[serverName];
    if (!yamlEntry || yamlEntry.source !== 'yaml') {
      return false;
    }
    const yamlRecord = yamlEntry as unknown as Record<string, unknown>;
    const rawRecord = rawConfig as unknown as Record<string, unknown>;
    const yamlOptions = this.yamlServerOptions.get(serverName) as
      | Record<string, unknown>
      | undefined;
    const { clientSecret, oauthHeaders } = (this.sealed && yamlEntry.secretMarks) || {};
    return ADMIN_CONFIGURABLE_FIELDS.every((field) => {
      const rawVal = rawRecord[field];
      if (rawVal === undefined) return yamlOptions?.[field] === undefined;
      /** The copy has marks for these here, so this process's own librechat.yaml decides. */
      const isMarked =
        (field === 'oauth' && clientSecret != null) ||
        (field === 'oauth_headers' && oauthHeaders != null);
      return deepEqual(isMarked ? yamlOptions?.[field] : yamlRecord[field], rawVal);
    });
  }

  /**
   * Ensures a single config-source server is initialized.
   * Cache key is scoped by config hash to prevent cross-tenant poisoning.
   * Deduplicates concurrent init requests for the same server+config.
   * Stale failure stubs are retried after `CONFIG_STUB_RETRY_MS` to recover from transient errors.
   */
  private async ensureSingleConfigServer(
    serverName: string,
    rawConfig: t.MCPOptions,
    allowlists: ResolvedMCPAllowlists,
    limit: <T>(task: () => Promise<T>) => Promise<T> = (task) => task(),
    tier: 'config' | 'user' = 'config',
    retryAfterMs: number = CONFIG_STUB_RETRY_MS,
  ): Promise<t.ParsedServerConfig | undefined> {
    const cacheKey = this.configCacheKey(serverName, rawConfig, allowlists);

    const cached = await this.configCacheRepo.get(cacheKey);
    if (cached) {
      const isStaleStub =
        cached.inspectionFailed && Date.now() - (cached.updatedAt ?? 0) >= retryAfterMs;
      if (!isStaleStub) {
        return cached;
      }
      logger.info('[MCP][config] Retrying stale failure stub');
    }

    const pending = this.pendingConfigInits.get(cacheKey);
    if (pending) {
      try {
        return await pending;
      } catch (error) {
        if (error instanceof MCPConfigInitializationCanceledError) {
          return this.ensureSingleConfigServer(
            serverName,
            rawConfig,
            allowlists,
            limit,
            tier,
            retryAfterMs,
          );
        }
        throw error;
      }
    }

    // Only the caller that owns the cold initialization consumes shared capacity.
    // Joiners await the single-flight promise directly instead of filling every
    // slot while the same inspection runs once.
    const initPromise = limit(() =>
      this.lazyInitConfigServer(cacheKey, serverName, rawConfig, allowlists, tier),
    );
    this.pendingConfigInits.set(cacheKey, initPromise);

    try {
      return await initPromise;
    } finally {
      this.pendingConfigInits.delete(cacheKey);
    }
  }

  /**
   * Lazily initializes a config-source MCP server: inspects capabilities/tools, then
   * stores the parsed config in the config cache with `source: 'config'`.
   */
  private async lazyInitConfigServer(
    cacheKey: string,
    serverName: string,
    rawConfig: t.MCPOptions,
    allowlists: ResolvedMCPAllowlists,
    tier: 'config' | 'user',
  ): Promise<t.ParsedServerConfig | undefined> {
    const prefix = `[MCP][${tier === 'user' ? 'added' : 'config'}]`;
    if (this.sealed) {
      await this.inspectThroughWeb();
      return this.configCacheRepo.getCurrent
        ? this.configCacheRepo.getCurrent(cacheKey)
        : this.configCacheRepo.get(cacheKey);
    }
    logger.info(`${prefix} Lazy-initializing ${tier}-source server`);

    const source = resolveServerSource(rawConfig, tier);

    try {
      const configForInspection = { ...rawConfig, source } as t.ParsedServerConfig;
      const { allowedDomains, allowedAddresses } = allowlists;
      const inspected = await withTimeout(
        this.inspect(serverName, configForInspection, { allowedDomains, allowedAddresses }),
        CONFIG_SERVER_INIT_TIMEOUT_MS,
        `${prefix} Server initialization timed out`,
      );

      const parsedConfig = markSignInSecrets(serverName, { ...inspected, source }, this.sealer);
      await this.upsertConfigCache(cacheKey, parsedConfig);

      logger.info(
        `${prefix} Initialized: toolCount=${parsedConfig.toolFunctions ? Object.keys(parsedConfig.toolFunctions).length : 0}, ` +
          `duration=${parsedConfig.initDuration ?? 'N/A'}ms`,
      );
      return parsedConfig;
    } catch {
      logger.error(`${prefix} Failed to initialize`);

      const stubConfig = markSignInSecrets(
        serverName,
        {
          ...rawConfig,
          inspectionFailed: true,
          source,
          updatedAt: Date.now(),
        },
        this.sealer,
      );
      try {
        await this.upsertConfigCache(cacheKey, stubConfig);
        logger.info(`${prefix} Stored stub config for recovery`);
      } catch {
        logger.error(`${prefix} Failed to store stub config; will retry on next request`);
      }
      return stubConfig;
    }
  }

  /**
   * Writes a config to `configCacheRepo` using the atomic upsert operation.
   * Safe for cross-process races — the underlying cache handles add-or-update internally.
   */
  private async upsertConfigCache(cacheKey: string, config: t.ParsedServerConfig): Promise<void> {
    await this.configCacheRepo.upsert(cacheKey, config);
  }

  /**
   * Clears the config-source server cache, forcing re-inspection on next access.
   * Called when admin config overrides change (e.g., mcpServers mutation).
   *
   * @returns Names of servers that were evicted from the config cache.
   *          Callers should disconnect active connections for these servers.
   */
  public async invalidateConfigCache(): Promise<string[]> {
    /** Hiding decisions are dropped first, so lookups stop using them at once, and again last. */
    this.hiddenServers.clear();
    const allCached = await this.configCacheRepo.getAll();
    const evictedNames = [
      ...new Set(Object.keys(allCached).map((key) => this.parseServerNameFromConfigCacheKey(key))),
    ];

    await Promise.all([
      this.configCacheRepo.reset(),
      /** A lookup by name may hold a server of a plugin as the old lists of addresses had it. */
      this.readThroughCache.clear(),
      // Operator config changes are global, so the eviction crosses tenants.
      this.readThroughCacheAll.invalidateAllGlobal(),
    ]);
    /** Drops a decision resolved meanwhile from a merged config that was still being cleared. */
    this.hiddenServers.clear();

    if (evictedNames.length > 0) {
      logger.info(
        `[MCPServersRegistry] Config server cache invalidated, evicted: ${evictedNames.join(', ')}`,
      );
    }
    return evictedNames;
  }

  // TODO: Refactor callers to use config.requiresOAuth directly instead of this method.
  // Known gap: config-source OAuth servers are not included here because callers
  // (OAuthReconnectionManager, UserController) lack request context to resolve configServers.
  // Config-source OAuth auto-reconnection and uninstall cleanup require a separate mechanism.
  public async getOAuthServers(
    userId?: string,
    options?: t.MCPServerLookupOptions,
  ): Promise<Set<string>> {
    const allServers = await this.getAllServerConfigs(userId, undefined, undefined, options);
    const oauthServers = Object.entries(allServers).filter(([, config]) => config.requiresOAuth);
    return new Set(oauthServers.map(([name]) => name));
  }

  public async reset(): Promise<void> {
    await this.cacheConfigsRepo.reset();
    await this.configCacheRepo.reset();
    await this.readThroughCache.clear();
    await this.readThroughCacheAll.invalidateAllGlobal();
    this.hiddenServers.clear();
    this.resetYamlServerNamesMemo();
  }

  public async removeServer(
    serverName: string,
    storageLocation: 'CACHE' | 'DB',
    userId?: string,
  ): Promise<boolean> {
    const configRepo = this.getConfigRepository(storageLocation);
    let removed: boolean | void;
    try {
      removed = await configRepo.remove(serverName, userId);
    } catch (error) {
      await this.invalidateAfterCommittedFailure(error, serverName, userId, storageLocation);
      throw error;
    }
    await this.invalidateCommitted(removed !== false, () =>
      this.invalidateServerReadCaches(serverName, userId, storageLocation),
    );
    if (storageLocation === 'CACHE') {
      this.resetYamlServerNamesMemo();
    }
    return removed !== false;
  }

  private getConfigRepository(storageLocation: 'CACHE' | 'DB'): IServerConfigsRepositoryInterface {
    switch (storageLocation) {
      case 'CACHE':
        return this.cacheConfigsRepo;
      case 'DB':
        return this.dbConfigsRepo;
      default:
        throw new Error(
          `MCPServersRegistry: The provided storage location "${storageLocation}" is not supported`,
        );
    }
  }

  /** Tenant-scoped because DB-backed lookups are filtered by the active tenant:
   *  an entry populated in one tenant's context must never satisfy another's. */
  private getReadThroughCacheKey(serverName: string, userId?: string, role?: string): string {
    return scopedCacheKey(
      userId ? `${serverName}::${userId}${role != null ? `::role:${role}` : ''}` : serverName,
    );
  }

  /**
   * DB-backed servers and their ACL grants are tenant-scoped data, so their
   * invalidation stays within the acting tenant. CACHE-tier (YAML/App
   * repository) entries are global, so those mutations evict across tenants:
   * the per-server cache cannot enumerate tenant-scoped keys, so it clears the
   * namespace, and the aggregate map uses its global path.
   */
  /**
   * Drops users' cached views of a DB server after their access to it changed outside the
   * registry (a marketplace grant or revoke), so the change shows on the next read. The merged
   * view is invalidated once per call, however many users it names.
   */
  public async invalidateServerAccess(
    serverName: string,
    userIds: string | readonly string[],
  ): Promise<void> {
    const users = typeof userIds === 'string' ? [userIds] : [...new Set(userIds)];
    await Promise.all([
      this.invalidateServerReadCaches(serverName, undefined, 'DB'),
      ...users.map((userId) =>
        this.readThroughCache.delete(this.getReadThroughCacheKey(serverName, userId)),
      ),
    ]);
  }

  private async invalidateServerReadCaches(
    serverName: string,
    userId?: string,
    storageLocation?: 'CACHE' | 'DB',
  ): Promise<void> {
    if (storageLocation === 'CACHE') {
      await Promise.all([
        this.readThroughCache.clear(),
        this.readThroughCacheAll.invalidateAllGlobal(),
      ]);
      return;
    }

    const deletes = [
      this.readThroughCache.delete(this.getReadThroughCacheKey(serverName)),
      this.readThroughCacheAll.invalidateAll(),
    ];

    if (userId) {
      deletes.push(this.readThroughCache.delete(this.getReadThroughCacheKey(serverName, userId)));
    }

    await Promise.all(deletes);
  }

  private async getOperatorManagedServerNames(
    reservedServerNames: Iterable<string> = [],
  ): Promise<string[]> {
    const yamlNames = await this.getYamlServerNames();

    return [...new Set([...yamlNames, ...reservedServerNames])];
  }

  private parseServerNameFromConfigCacheKey(cacheKey: string): string {
    const lastColon = cacheKey.lastIndexOf(':');
    return lastColon > 0 ? cacheKey.slice(0, lastColon) : cacheKey;
  }

  private warnOnOperatorManagedNameCollisions(
    operatorConfigs: Record<string, t.ParsedServerConfig>,
    candidateConfigs: Record<string, t.ParsedServerConfig>,
    operatorSource: 'Config' | 'YAML',
  ): void {
    const shadowedNames = Object.keys(operatorConfigs).filter(
      (serverName) => candidateConfigs[serverName]?.source === 'user',
    );
    if (!shadowedNames.length) {
      return;
    }

    logger.warn(
      `[MCPServersRegistry] ${operatorSource} MCP server(s) shadow DB-backed servers with ${shadowedNames.length} colliding name(s); DB records remain stored but hidden`,
    );
  }

  private resetYamlServerNamesMemo(): void {
    this.yamlServerNames = null;
    this.yamlServerNamesPromise = null;
  }

  /**
   * Returns memoized YAML server names. Populated lazily on first call after boot/reset.
   * YAML servers don't change after boot, so this avoids repeated `getAll()` calls.
   * Uses promise deduplication to prevent concurrent cold-start double-fetch.
   */
  private getYamlServerNames(): Promise<Set<string>> {
    if (this.yamlServerNames) {
      return Promise.resolve(this.yamlServerNames);
    }
    if (this.yamlServerNamesPromise) {
      return this.yamlServerNamesPromise;
    }
    this.yamlServerNamesPromise = this.cacheConfigsRepo
      .getAll()
      .then((configs) => {
        this.yamlServerNames = new Set(Object.keys(configs));
        this.yamlServerNamesPromise = null;
        return this.yamlServerNames;
      })
      .catch((err) => {
        this.yamlServerNamesPromise = null;
        throw err;
      });
    return this.yamlServerNamesPromise;
  }

  /**
   * Produces a config-cache key scoped by server name AND a hash of the raw config plus the
   * effective allowlists. Hashing the raw config prevents cross-tenant poisoning when two
   * tenants define the same server name with different configurations; hashing the allowlists
   * prevents poisoning when the same config resolves differently because tenants have different
   * `mcpSettings.allowedDomains` / `allowedAddresses` (so one tenant's inspection result — e.g.
   * an `inspectionFailed` stub from a rejected domain — never satisfies another tenant's lookup).
   *
   * A credential with a mark counts by its mark, so a process that cannot open it finds the same key.
   */
  private configCacheKey(
    serverName: string,
    rawConfig: t.MCPOptions,
    allowlists?: ResolvedMCPAllowlists,
  ): string {
    const payload = {
      rawConfig: withSecretMarks(rawConfig),
      allowedDomains: allowlists?.allowedDomains ?? null,
      allowedAddresses: allowlists?.allowedAddresses ?? null,
    };
    const sorted = JSON.stringify(payload, (_key, value: unknown) => {
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        return Object.fromEntries(
          Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        );
      }
      return value;
    });
    const hash = createHash('sha256').update(sorted).digest('hex').slice(0, 16);
    return `${serverName}:${hash}`;
  }
}
