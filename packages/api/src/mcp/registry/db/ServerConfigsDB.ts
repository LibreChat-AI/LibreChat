import { Types } from 'mongoose';
import { logger, encryptV2, decryptV2, createMethods } from '@librechat/data-schemas';
import {
  ResourceType,
  AccessRoleIds,
  PrincipalType,
  PermissionBits,
} from 'librechat-data-provider';
import type { AllMethods, MCPServerDocument, IAgent } from '@librechat/data-schemas';
import type { IServerConfigsRepositoryInterface } from '~/mcp/registry/ServerConfigsRepositoryInterface';
import type { ParsedServerConfig, AddServerResult } from '~/mcp/types';
import type { ResolvedPrincipal } from '~/types/principal';
import {
  getUserApiKeyVariable,
  userApiKeyHeader,
  preserveOmittedOAuthBindingFields,
  getChangedOAuthSecretBindingFields,
} from '~/mcp/registry/binding';
import {
  filterUserApiKeyHeaders,
  getApiKeyHeaderName,
  isGeneratedUserApiKeyVariable,
} from '~/mcp/headers';
import { MCPCommittedWriteError, MCPOAuthSecretReentryRequiredError } from '~/mcp/errors';
import { requireApiKeyReentryForRebinding } from '~/mcp/registry/reentry';
import { normalizeLegacyHeaderMaps } from '~/mcp/registry/compat';
import { AccessControlService } from '~/acl/accessControlService';
import { withSecretMarks } from '~/mcp/sealed';
import { markSecret } from '~/mcp/mark';

/**
 * Regex patterns for credential/env placeholders that should not be allowed in user-provided configs.
 * These would substitute server credentials or the CALLING user's data, creating exfiltration risks
 * when MCP servers are shared between users.
 */
const DANGEROUS_CREDENTIAL_PATTERNS = [
  /\$\{[^}]+\}/g,
  /\{\{LIBRECHAT_OPENID_[^}]+\}\}/g,
  /\{\{LIBRECHAT_USER_[^}]+\}\}/g,
  /\{\{LIBRECHAT_GRAPH_[^}]+\}\}/g,
  /\{\{LIBRECHAT_BODY_[^}]+\}\}/g,
];

const BLOCKED_USER_OAUTH_ENDPOINT_PARAMS = ['audience', 'resource'] as const;

/**
 * Sanitizes headers by removing dangerous credential placeholders.
 * This prevents credential exfiltration when MCP servers are shared between users.
 *
 * @param headers - The headers object to sanitize
 * @returns Sanitized headers with dangerous placeholders removed
 */
function sanitizeCredentialPlaceholders(
  headers?: Record<string, string>,
): Record<string, string> | undefined {
  if (!headers) {
    return headers;
  }

  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    let sanitizedValue = value;
    for (const pattern of DANGEROUS_CREDENTIAL_PATTERNS) {
      sanitizedValue = sanitizedValue.replace(pattern, '');
    }
    sanitized[key] = sanitizedValue;
  }
  return filterUserApiKeyHeaders(sanitized);
}

/**
 * Sanitizes every header map a shared config carries. `requestHeaders` is
 * included because it reaches the upstream server exactly like `headers` does:
 * left unsanitized, a user-managed config could name a privileged placeholder
 * there and have the runtime resolve it at chat time. Absent maps stay omitted
 * because BSON can serialize explicit undefined properties as null.
 */
function sanitizeConfigHeaderMaps(config: ParsedServerConfig): ParsedServerConfig {
  const { headers, requestHeaders, ...rest } = config as ParsedServerConfig & {
    headers?: Record<string, string>;
    requestHeaders?: Record<string, string>;
  };
  return {
    ...rest,
    ...(headers != null && { headers: sanitizeCredentialPlaceholders(headers) }),
    ...(requestHeaders != null && {
      requestHeaders: sanitizeCredentialPlaceholders(requestHeaders),
    }),
  } as ParsedServerConfig;
}

function stripBlockedOAuthEndpointParams(url?: string): string | undefined {
  if (!url) {
    return url;
  }

  try {
    const parsed = new URL(url);
    BLOCKED_USER_OAUTH_ENDPOINT_PARAMS.forEach((param) => parsed.searchParams.delete(param));
    return parsed.href;
  } catch {
    return url;
  }
}

function sanitizeUserManagedOAuthConfig(config: ParsedServerConfig): ParsedServerConfig {
  if (!config.oauth) {
    return config;
  }

  const {
    audience: _audience,
    forward_audience_on_refresh: _forwardAudienceOnRefresh,
    send_resource_parameter: _sendResourceParameter,
    skip_offline_access_consent_prompt: _skipOfflineAccessConsentPrompt,
    skip_issuer_check: _skipIssuerCheck,
    ...oauth
  } = config.oauth;
  return {
    ...config,
    oauth: {
      ...oauth,
      ...(config.oauth.authorization_url && {
        authorization_url: stripBlockedOAuthEndpointParams(config.oauth.authorization_url),
      }),
      ...(config.oauth.token_url && {
        token_url: stripBlockedOAuthEndpointParams(config.oauth.token_url),
      }),
    },
  };
}

type AgentGrantCandidate = Pick<IAgent, '_id' | 'author' | 'mcpServerGrants'>;

function hasMatchingGrant(agent: AgentGrantCandidate, server: MCPServerDocument): boolean {
  return (agent.mcpServerGrants ?? []).some(
    (grant) =>
      grant.name === server.serverName &&
      grant.source === 'user' &&
      grant.dbId === server._id.toString(),
  );
}

/**
 * DB backed config storage
 * Handles CRUD Methods of dynamic mcp servers
 * Will handle Permission ACL
 */
export class ServerConfigsDB implements IServerConfigsRepositoryInterface {
  private _dbMethods: AllMethods;
  private _aclService: AccessControlService;

  /** @param sealed This process cannot open a stored credential and holds its mark instead. */
  constructor(
    mongoose: typeof import('mongoose'),
    private readonly sealed = false,
  ) {
    if (!mongoose) {
      throw new Error('ServerConfigsDB requires mongoose instance');
    }
    this._dbMethods = createMethods(mongoose);
    this._aclService = new AccessControlService(mongoose);
  }

  /** The agent's author must still be able to VIEW the exact database server. */
  private async eligibleAgentIds(
    agents: AgentGrantCandidate[],
    server: MCPServerDocument,
  ): Promise<Set<string>> {
    const matched = agents.filter((agent) => hasMatchingGrant(agent, server));
    const authors = [
      ...new Set(
        matched
          .map((agent) => agent.author?.toString())
          .filter((author): author is string => Boolean(author) && Types.ObjectId.isValid(author)),
      ),
    ];
    const allowed = await Promise.all(
      authors.map(async (author) => {
        const principalsList = await this._aclService.getUserPrincipals({ userId: author });
        const ids = await this._aclService.findAccessibleResourcesForPrincipals({
          principalsList,
          resourceType: ResourceType.MCPSERVER,
          requiredPermissions: PermissionBits.VIEW,
          resourceIds: [server._id],
        });
        return ids.some((id) => id.toString() === server._id.toString()) ? author : undefined;
      }),
    );
    const allowedAuthors = new Set(allowed.filter((author): author is string => Boolean(author)));
    return new Set(
      matched
        .filter((agent) => allowedAuthors.has(agent.author.toString()))
        .map((agent) => agent._id.toString()),
    );
  }

  /** Batch each author's current server permissions across the full getAll candidate set. */
  private async eligibleServers(
    agents: AgentGrantCandidate[],
    servers: MCPServerDocument[],
  ): Promise<MCPServerDocument[]> {
    const byAuthor = new Map<string, Set<Types.ObjectId>>();
    for (const agent of agents) {
      const author = agent.author?.toString();
      if (!author || !Types.ObjectId.isValid(author)) continue;
      for (const server of servers) {
        if (!hasMatchingGrant(agent, server)) continue;
        const ids = byAuthor.get(author) ?? new Set<Types.ObjectId>();
        ids.add(server._id);
        byAuthor.set(author, ids);
      }
    }
    const allowed = await Promise.all(
      [...byAuthor].map(async ([author, ids]) => {
        const principalsList = await this._aclService.getUserPrincipals({ userId: author });
        const visible = await this._aclService.findAccessibleResourcesForPrincipals({
          principalsList,
          resourceType: ResourceType.MCPSERVER,
          requiredPermissions: PermissionBits.VIEW,
          resourceIds: [...ids],
        });
        return { author, ids: new Set(visible.map((id) => id.toString())) };
      }),
    );
    const byAllowedAuthor = new Map(allowed.map(({ author, ids }) => [author, ids]));
    return servers.filter((server) =>
      agents.some(
        (agent) =>
          hasMatchingGrant(agent, server) &&
          byAllowedAuthor.get(agent.author.toString())?.has(server._id.toString()),
      ),
    );
  }

  private async hasAccessViaAgent(server: MCPServerDocument): Promise<boolean> {
    const agents = await this._dbMethods.getAgentsByMCPServerName(server.serverName);
    const eligible = await this.eligibleAgentIds(agents, server);
    if (!eligible.size) return false;
    const ids = await this.findAccessibleAgentIds(
      agents.filter((agent) => eligible.has(agent._id.toString())).map((agent) => agent._id),
    );
    return ids.length > 0;
  }

  /**
   * Creates a new MCP server and grants owner permissions to the user.
   * @param serverName - Placeholder name kept for repository compatibility; final serverName comes from config.title
   * @param config - Server configuration to store
   * @param userId - ID of the user creating the server (required)
   * @returns The created server result with serverName and config (including dbId)
   * @throws Error if userId is not provided
   */
  public async add(
    serverName: string,
    config: ParsedServerConfig,
    userId?: string,
    reservedServerNames?: Iterable<string>,
  ): Promise<AddServerResult> {
    return this.create(serverName, config, userId, reservedServerNames);
  }

  /**
   * Creates the server a marketplace listing materializes. It is stored like any user server but
   * gets no OWNER row: nobody edits or shares it outside a new approved version, and the only ACL
   * rows on it are the installers' VIEW grants. `authorId` names the publishing user for display.
   */
  public async addForListing(
    config: ParsedServerConfig,
    authorId: string,
    listingId: string,
    reservedServerNames?: Iterable<string>,
  ): Promise<AddServerResult> {
    return this.create('listing', config, authorId, reservedServerNames, listingId);
  }

  private async create(
    serverName: string,
    config: ParsedServerConfig,
    userId?: string,
    reservedServerNames?: Iterable<string>,
    listingId?: string,
  ): Promise<AddServerResult> {
    logger.debug(
      `[ServerConfigsDB.add] Creating DB-backed server from config title. Placeholder: ${serverName}; userId: ${userId}`,
    );
    if (!userId) {
      throw new Error(
        '[ServerConfigsDB.add] User ID is required to create a database-stored MCP server.',
      );
    }

    const sanitizedConfig = sanitizeUserManagedOAuthConfig(sanitizeConfigHeaderMaps(config));

    /** Transformed user-provided API key config (adds customUserVars and headers) */
    const transformedConfig = this.transformUserApiKeyConfig(sanitizedConfig);
    /** Encrypted config before storing in database */
    const encryptedConfig = await this.encryptConfig(transformedConfig);
    const createdServer = await this._dbMethods.createMCPServer({
      config: encryptedConfig,
      author: userId,
      reservedServerNames,
      ...(listingId ? { listingId } : {}),
    });
    const created = {
      serverName: createdServer.serverName,
      config: await this.mapDBServerToParsedConfig(createdServer),
    };
    if (listingId) {
      return created;
    }
    try {
      await this._aclService.grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.MCPSERVER,
        resourceId: createdServer._id,
        accessRoleId: AccessRoleIds.MCPSERVER_OWNER,
        grantedBy: userId,
      });
    } catch (error) {
      /** The server exists already, so the failure must not read as a create that never happened. */
      throw new MCPCommittedWriteError(created, error);
    }
    return created;
  }

  /**
   *
   * @param serverName mcp server unique identifier "serverName"
   * @param config new Configuration to update
   * @param userId user id required to update DB server config
   */
  public async update(
    serverName: string,
    config: ParsedServerConfig,
    userId?: string,
  ): Promise<ParsedServerConfig> {
    const configToSave = await this.prepareUpdate(serverName, config, userId);
    const saved = await this._dbMethods.updateMCPServer(serverName, { config: configToSave });
    if (!saved) {
      throw new Error(`[ServerConfigsDB.update] MCP server "${serverName}" no longer exists.`);
    }
    return await this.mapDBServerToParsedConfig(saved);
  }

  public async updateWithPrevious(serverName: string, config: ParsedServerConfig, userId: string) {
    const configToSave = await this.prepareUpdate(serverName, config, userId);
    const change = await this._dbMethods.replaceMCPServerConfig(serverName, configToSave);
    if (!change) {
      throw new Error(`[ServerConfigsDB.update] MCP server "${serverName}" no longer exists.`);
    }
    const [previous, next] = await Promise.all([
      this.mapDBServerToParsedConfig(change.previous),
      this.mapDBServerToParsedConfig(change.next),
    ]);
    return { previous, next };
  }

  private async prepareUpdate(serverName: string, config: ParsedServerConfig, userId?: string) {
    if (!userId) {
      throw new Error(
        '[ServerConfigsDB.update] User ID is required to update a database-stored MCP server.',
      );
    }

    const existingServer = await this._dbMethods.findMCPServerByServerName(serverName);

    if (existingServer) {
      requireApiKeyReentryForRebinding(existingServer.config, config);
    }

    let configToSave: ParsedServerConfig = sanitizeUserManagedOAuthConfig(
      sanitizeConfigHeaderMaps(config),
    );

    const existingOAuth = existingServer?.config?.oauth;
    const existingOAuthSecret = existingOAuth?.client_secret;
    const preservesOAuthSecret =
      !config.oauth?.client_secret && !!existingOAuthSecret && !!configToSave.oauth;
    if (preservesOAuthSecret && existingServer && existingOAuth && configToSave.oauth) {
      configToSave = {
        ...configToSave,
        oauth: preserveOmittedOAuthBindingFields(existingOAuth, configToSave.oauth),
      };
      const changedFields = getChangedOAuthSecretBindingFields(existingServer.config, configToSave);
      if (changedFields.length > 0) {
        throw new MCPOAuthSecretReentryRequiredError(changedFields);
      }
    }

    /** Transformed user-provided API key config (adds customUserVars and headers) */
    configToSave = this.transformUserApiKeyConfig(configToSave, existingServer?.config);

    /** Encrypted config before storing in database */
    configToSave = await this.encryptConfig(configToSave);

    if (preservesOAuthSecret && existingOAuthSecret && configToSave.oauth) {
      configToSave = {
        ...configToSave,
        oauth: {
          ...configToSave.oauth,
          client_secret: existingOAuthSecret,
        },
      };
    }

    if (
      config.apiKey?.source === 'admin' &&
      !config.apiKey?.key &&
      existingServer?.config?.apiKey?.source === 'admin' &&
      existingServer?.config?.apiKey?.key
    ) {
      configToSave = {
        ...configToSave,
        apiKey: {
          source: configToSave.apiKey!.source,
          authorization_type: configToSave.apiKey!.authorization_type,
          custom_header: configToSave.apiKey?.custom_header,
          key: existingServer.config.apiKey.key,
        },
      };
    }

    return configToSave;
  }

  /**
   * Atomic add-or-update. For DB-backed servers this delegates to update since
   * DB servers are always created via the explicit add() flow with ACL setup.
   * Config-source servers should use configCacheRepo, not dbConfigsRepo.
   */
  public async upsert(
    serverName: string,
    config: ParsedServerConfig,
    userId?: string,
  ): Promise<void> {
    if (!userId) {
      throw new Error(
        `[ServerConfigsDB.upsert] User ID is required for DB-backed MCP server upsert of "${serverName}". ` +
          'Config-source servers should use configCacheRepo, not dbConfigsRepo.',
      );
    }
    await this.update(serverName, config, userId);
  }

  /**
   * Deletes an MCP server and removes all associated ACL entries.
   * @param serverName - The serverName of the server to remove
   * @param userId - User performing the deletion (for logging)
   */
  public async remove(serverName: string, userId?: string): Promise<boolean> {
    logger.debug(`[ServerConfigsDB.remove] removing ${serverName}. UserId: ${userId}`);
    const deletedServer = await this._dbMethods.deleteMCPServer(serverName);
    if (deletedServer && deletedServer._id) {
      logger.debug(`[ServerConfigsDB.remove] removing all permissions entries of ${serverName}.`);
      try {
        await this._aclService.removeAllPermissions({
          resourceType: ResourceType.MCPSERVER,
          resourceId: deletedServer._id!,
        });
      } catch (error) {
        throw new MCPCommittedWriteError(true, error);
      }
      return true;
    }
    logger.warn(`[ServerConfigsDB.remove] server with serverName ${serverName} does not exist`);
    return false;
  }

  /**
   * Reads a stored MCP server configuration directly by serverName without checking sharing entries.
   * The caller must have already authorized the request for this server.
   */
  public async getByName(serverName: string): Promise<ParsedServerConfig | undefined> {
    const server = await this._dbMethods.findMCPServerByServerName(serverName);
    if (!server) return undefined;
    return await this.mapDBServerToParsedConfig(server);
  }

  /**
   * Reads a stored MCP server configuration directly by id without checking sharing entries.
   * The caller must have already authorized the request for this server.
   */
  public async getById(id: string): Promise<ParsedServerConfig | undefined> {
    const server = await this._dbMethods.findMCPServerByObjectId(id);
    if (!server) return undefined;
    return await this.mapDBServerToParsedConfig(server);
  }

  /**
   * Retrieves a single MCP server configuration by its serverName.
   * @param serverName - The serverName of the server to retrieve
   * @param userId - the user id provide the scope of the request. If the user Id is not provided, only publicly visible servers are returned.
   * @returns The parsed server config or undefined if not found. If accessed via agent, consumeOnly will be true.
   */
  public async get(
    serverName: string,
    userId?: string,
    role?: string,
  ): Promise<ParsedServerConfig | undefined> {
    if (userId) {
      /** Each lookup is bounded to this server or the agents that reference it. Resolve the
       *  principal set once so direct and agent ACL checks can start together. */
      const [server, principalsList, candidates] = await Promise.all([
        this._dbMethods.findMCPServerByServerName(serverName),
        this._aclService.getUserPrincipals({ userId, role }),
        this._dbMethods.getAgentsByMCPServerName(serverName),
      ]);
      if (!server) return undefined;

      const [directlyAccessibleIds, accessibleAgentIds] = await Promise.all([
        this._aclService.findAccessibleResourcesForPrincipals({
          principalsList,
          resourceType: ResourceType.MCPSERVER,
          requiredPermissions: PermissionBits.VIEW,
          resourceIds: [server._id],
        }),
        this.findAccessibleAgentIds(
          candidates.map((agent) => agent._id),
          userId,
          principalsList,
        ),
      ]);
      if (directlyAccessibleIds.some((id) => id.toString() === server._id.toString())) {
        logger.debug(
          `[ServerConfigsDB.get] getting ${serverName} for user with the UserId: ${userId}`,
        );
        return await this.mapDBServerToParsedConfig(server);
      }
      const eligible =
        accessibleAgentIds.length > 0
          ? await this.eligibleAgentIds(
              candidates.filter((agent) =>
                accessibleAgentIds.some((id) => id.toString() === agent._id.toString()),
              ),
              server,
            )
          : new Set<string>();
      if (eligible.size > 0) {
        logger.debug(
          `[ServerConfigsDB.get] user ${userId} accessing ${serverName} via agent (consumeOnly)`,
        );
        return {
          ...(await this.mapDBServerToParsedConfig(server)),
          consumeOnly: true,
          conveyedBy: candidates
            .filter((agent) => eligible.has(agent._id.toString()))
            .map((agent) => agent.id),
        };
      }
      return undefined;
    }

    const server = await this._dbMethods.findMCPServerByServerName(serverName);
    if (!server) return undefined;
    const directlyAccessibleMCPIds = (
      await this._aclService.findPubliclyAccessibleResources({
        resourceType: ResourceType.MCPSERVER,
        requiredPermissions: PermissionBits.VIEW,
      })
    ).map((id) => id.toString());
    if (directlyAccessibleMCPIds.indexOf(server._id.toString()) > -1) {
      return await this.mapDBServerToParsedConfig(server);
    }

    const hasAgentAccess = await this.hasAccessViaAgent(server);
    if (hasAgentAccess) {
      logger.debug(`[ServerConfigsDB.get] accessing ${serverName} via public agent (consumeOnly)`);
      return {
        ...(await this.mapDBServerToParsedConfig(server)),
        consumeOnly: true,
      };
    }

    return undefined;
  }

  /**
   * Agent-side access resolution bounded to the MCP-referencing candidate ids,
   * so the ACL query cost scales with agents that use MCP servers instead of
   * every accessible agent (#14016).
   */
  private findAccessibleAgentIds(
    candidateIds: Types.ObjectId[],
    userId?: string,
    principalsList: ResolvedPrincipal[] = [],
  ): Promise<Types.ObjectId[]> {
    if (candidateIds.length === 0) {
      return Promise.resolve([]);
    }
    if (userId) {
      return this._aclService.findAccessibleResourcesForPrincipals({
        principalsList,
        requiredPermissions: PermissionBits.VIEW,
        resourceType: ResourceType.AGENT,
        resourceIds: candidateIds,
      });
    }
    return this._aclService.findPubliclyAccessibleResources({
      resourceType: ResourceType.AGENT,
      requiredPermissions: PermissionBits.VIEW,
      resourceIds: candidateIds,
    });
  }

  /**
   * Return all DB stored configs (scoped by user Id if provided)
   * @param userId optional user id. if not provided only publicly shared mcp configs will be returned
   * @returns record of parsed configs
   */
  public async getAll(userId?: string, role?: string): Promise<Record<string, ParsedServerConfig>> {
    const candidatesPromise = this._dbMethods.getAgentsWithMCPServerNames();
    const principalsPromise: Promise<ResolvedPrincipal[]> | undefined = userId
      ? this._aclService.getUserPrincipals({ userId, role })
      : undefined;
    const principalsResolved = principalsPromise ?? Promise.resolve([] as ResolvedPrincipal[]);

    /** Direct-server ids depend on principals only for the user path; chaining
     *  attaches a rejection handler at creation for both branches, and the
     *  direct-server fetch follows the ids immediately. */
    const directResultsPromise = (
      principalsPromise
        ? principalsPromise.then((principalsList) =>
            this._aclService.findAccessibleResourcesForPrincipals({
              principalsList,
              requiredPermissions: PermissionBits.VIEW,
              resourceType: ResourceType.MCPSERVER,
            }),
          )
        : this._aclService.findPubliclyAccessibleResources({
            resourceType: ResourceType.MCPSERVER,
            requiredPermissions: PermissionBits.VIEW,
          })
    ).then((ids) => this._dbMethods.getListMCPServersByIds({ ids }));

    /** The agent-side ACL needs only candidates and principals; chaining it
     *  from those keeps the independent direct-server path off its critical
     *  path, and the outer settlement attaches handlers to everything else. */
    const agentAccessPromise = Promise.all([candidatesPromise, principalsResolved]).then(
      ([agentCandidates, principalsList]) =>
        this.findAccessibleAgentIds(
          agentCandidates.map((agent) => agent._id),
          userId,
          principalsList,
        ),
    );

    const [agentCandidates, accessibleAgentIds, directResults] = await Promise.all([
      candidatesPromise,
      agentAccessPromise,
      directResultsPromise,
    ]);

    logger.debug(
      `[ServerConfigsDB.getAll] resolving access for ${userId ?? 'public'}; ${agentCandidates.length} agent candidate(s) reference MCP servers`,
    );

    const parsedConfigs: Record<string, ParsedServerConfig> = {};
    const directData = directResults.data || [];
    const directNames = new Set(directData.map((server) => server.serverName));
    const directParsed = await Promise.all(
      directData.map((server) => this.mapDBServerToParsedConfig(server)),
    );
    directData.forEach((server, i) => {
      parsedConfigs[server.serverName] = directParsed[i];
    });

    const accessible = new Set(accessibleAgentIds.map((id) => id.toString()));
    const candidates = agentCandidates.filter((agent) => accessible.has(agent._id.toString()));
    const names = [
      ...new Set(
        candidates.flatMap((agent) =>
          (agent.mcpServerGrants ?? [])
            .filter(
              (grant) => grant.source === 'user' && grant.dbId && !directNames.has(grant.name),
            )
            .map((grant) => grant.name),
        ),
      ),
    ];
    if (names.length > 0) {
      const agentServers = await this._dbMethods.getListMCPServersByNames({ names });
      const valid = await this.eligibleServers(candidates, agentServers.data ?? []);
      const parsed = await Promise.all(
        valid.map((server) => this.mapDBServerToParsedConfig(server)),
      );
      valid.forEach((server, i) => {
        parsedConfigs[server.serverName] = { ...parsed[i], consumeOnly: true };
      });
    }

    return parsedConfigs;
  }

  /** No-op for DB storage; logs a warning if called. */
  public async reset(): Promise<void> {
    logger.warn('Attempt to reset the DB config storage');
    return;
  }

  /**
   * Maps a MongoDB server document to the ParsedServerConfig format.
   * Decrypts sensitive fields (oauth.client_secret) after retrieval.
   */
  private async mapDBServerToParsedConfig(
    serverDBDoc: MCPServerDocument,
  ): Promise<ParsedServerConfig> {
    const authorId =
      serverDBDoc.author != null
        ? (serverDBDoc.author as unknown as Types.ObjectId | string).toString()
        : undefined;
    const config: ParsedServerConfig = {
      ...serverDBDoc.config,
      dbId: (serverDBDoc._id as Types.ObjectId).toString(),
      source: 'user',
      updatedAt: serverDBDoc.updatedAt?.getTime(),
      ...(authorId ? { author: authorId } : {}),
    };
    return sanitizeUserManagedOAuthConfig(
      await this.decryptConfig(normalizeLegacyHeaderMaps(config)),
    );
  }

  /**
   * Transforms user-provided API key config by auto-generating customUserVars and headers.
   * This is a config transformation, not encryption.
   * @param config - The server config to transform
   * @returns The transformed config with customUserVars and headers set up
   */
  private transformUserApiKeyConfig(
    config: ParsedServerConfig,
    existingConfig?: ParsedServerConfig,
  ): ParsedServerConfig {
    const { customUserVars, ...rest } = config;
    const vars =
      customUserVars &&
      Object.fromEntries(
        Object.entries(customUserVars).filter(([name]) => !isGeneratedUserApiKeyVariable(name)),
      );
    if (config.apiKey?.source !== 'user') {
      return vars ? { ...rest, customUserVars: vars } : rest;
    }

    const variable = getUserApiKeyVariable(config, existingConfig);
    const headerName = getApiKeyHeaderName(config.apiKey);
    const { name, value } = userApiKeyHeader(config, variable);
    const { key: _removed, ...apiKey } = config.apiKey;
    const headers = 'headers' in config ? config.headers : undefined;
    return {
      ...rest,
      apiKey,
      customUserVars: {
        ...vars,
        [variable]: { title: 'API Key', description: 'Your API key for this MCP server' },
      },
      headers: {
        ...Object.fromEntries(
          Object.entries(headers ?? {}).filter(([key]) => key.toLowerCase() !== name),
        ),
        [headerName]: value,
      },
    } as ParsedServerConfig;
  }

  /**
   * Encrypts sensitive fields in config before database storage.
   * Encrypts oauth.client_secret and apiKey.key (when source === 'admin').
   * Throws on failure to prevent storing plaintext secrets.
   */
  private async encryptConfig(config: ParsedServerConfig): Promise<ParsedServerConfig> {
    if (this.sealed) {
      throw new Error('This process cannot store an MCP server');
    }
    const { secretMarks: _marks, ...server } = config;
    let result: ParsedServerConfig = server;

    if (result.apiKey?.source === 'admin' && result.apiKey.key) {
      try {
        result.apiKey = {
          ...result.apiKey,
          key: await encryptV2(result.apiKey.key),
        };
      } catch (error) {
        logger.error('[ServerConfigsDB.encryptConfig] Failed to encrypt apiKey.key', error);
        throw new Error('Failed to encrypt MCP server configuration');
      }
    }

    if (result.oauth?.client_secret) {
      try {
        result = {
          ...result,
          oauth: {
            ...result.oauth,
            client_secret: await encryptV2(result.oauth.client_secret),
          },
        };
      } catch (error) {
        logger.error('[ServerConfigsDB.encryptConfig] Failed to encrypt client_secret', error);
        throw new Error('Failed to encrypt MCP server configuration');
      }
    }

    return result;
  }

  /**
   * Decrypts sensitive fields in config after database retrieval.
   * Decrypts oauth.client_secret and apiKey.key (when source === 'admin').
   * Returns config without secret on failure (graceful degradation).
   */
  private async decryptConfig({
    secretMarks: _marks,
    ...config
  }: ParsedServerConfig): Promise<ParsedServerConfig> {
    const apiKey = config.apiKey?.source === 'admin' && config.apiKey.key;
    const clientSecret = config.oauth?.client_secret;
    let result: ParsedServerConfig = { ...config };
    if (apiKey || clientSecret) {
      result.secretMarks = {
        ...(apiKey && { apiKey: markSecret(apiKey) }),
        ...(clientSecret && { clientSecret: markSecret(clientSecret) }),
      };
    }
    if (this.sealed) {
      return { ...withSecretMarks(result), secretMarks: result.secretMarks };
    }

    if (result.apiKey?.source === 'admin' && result.apiKey.key) {
      try {
        result.apiKey = {
          ...result.apiKey,
          key: await decryptV2(result.apiKey.key),
        };
      } catch (error) {
        logger.warn(
          '[ServerConfigsDB.decryptConfig] Failed to decrypt apiKey.key, returning config without key',
          error,
        );

        const { key: _removedKey, ...apiKeyWithoutKey } = result.apiKey;
        result.apiKey = apiKeyWithoutKey;
      }
    }

    if (result.oauth?.client_secret) {
      const oauthConfig = result.oauth as { client_secret: string } & typeof result.oauth;
      try {
        result = {
          ...result,
          oauth: {
            ...oauthConfig,
            client_secret: await decryptV2(oauthConfig.client_secret),
          },
        };
      } catch (error) {
        logger.warn(
          '[ServerConfigsDB.decryptConfig] Failed to decrypt client_secret, returning config without secret',
          error,
        );

        const { client_secret: _removed, ...oauthWithoutSecret } = oauthConfig;
        result = {
          ...result,
          oauth: oauthWithoutSecret,
        };
      }
    }

    return result;
  }
}
