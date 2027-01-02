import { logger } from '@librechat/data-schemas';
import { Constants, normalizeServerName, stripServerNamePrefixes } from 'librechat-data-provider';
import type { JsonSchemaType } from '@librechat/data-schemas';
import type { MCPConnection } from '~/mcp/connection';
import type * as t from '~/mcp/types';
import {
  hasCustomUserVars,
  applyRequestHeaders,
  hasRuntimeContextPlaceholders,
  hasRuntimeUrlPlaceholders,
  toCatalogConnectionConfig,
  isUserSourced,
  isToolAllowed,
} from '~/mcp/utils';
import {
  findMCPRefusal,
  findMCPOAuthUrlRefusal,
  getAddressRule,
  extractMCPServerDomain,
} from '~/auth/domain';
import { normalizeJsonSchema, resolveJsonSchemaRefs } from '~/mcp/zod';
import { isDirectOpenIDBearerRecoveryEnabled } from '~/mcp/openid';
import { MCPConnectionFactory } from '~/mcp/MCPConnectionFactory';
import { warnOnIneffectiveOptional } from '~/mcp/optional';
import { MCPDomainNotAllowedError } from '~/mcp/errors';
import { detectOAuthRequirement } from '~/mcp/oauth';
import { isToolHiddenFromModel } from '~/mcp/apps';
import { resolveServerProxy } from '~/mcp/proxy';
import { isEnabled } from '~/utils';

/**
 * Whether a declared user variable, or a LibreChat placeholder this server may use, is part of its
 * host. Such a name exists only once the value is filled in, and the connection checks the address
 * it then has.
 */
function hasVariableHost(config: t.MCPOptions, origin: string, url?: string): boolean {
  const target = url != null ? { ...config, url } : config;
  if (hasRuntimeUrlPlaceholders(target) && origin.includes('{{librechat_')) return true;
  return Object.keys(config.customUserVars ?? {}).some((name) =>
    origin.includes(`{{${name.toLowerCase()}}}`),
  );
}

const OAUTH_ENDPOINT_FIELDS = ['authorization_url', 'token_url', 'revocation_endpoint'] as const;

function extractOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return 'unknown';
  }
}

function isHttpUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

async function assertAllowedOAuthEndpoints(
  serverName: string,
  server: t.ParsedServerConfig,
  allowedDomains?: string[] | null,
  allowedAddresses?: string[] | null,
): Promise<void> {
  if (server.url == null || server.oauth == null || server.requiresOAuth === false) return;

  const endpoints = OAUTH_ENDPOINT_FIELDS.flatMap((field) => {
    const url = server.oauth?.[field];
    if (typeof url !== 'string' || url.trim() === '') return [];
    const origin = extractOrigin(url);
    if (hasVariableHost(server, origin, url) && isHttpUrl(url)) return [];
    return [{ field, url, origin }];
  });

  if (endpoints.length === 0) return;

  const refusals = await Promise.all(
    endpoints.map(({ url }) => findMCPOAuthUrlRefusal(url, allowedDomains, allowedAddresses)),
  );

  for (let i = 0; i < endpoints.length; i++) {
    const refusal = refusals[i];
    const { field, origin } = endpoints[i];
    if (refusal === 'domain') {
      throw new MCPDomainNotAllowedError(origin);
    }
    const unknown = refusal === 'unresolved' && isUserSourced(server);
    if (refusal === 'blocked' || unknown) {
      const reason =
        refusal === 'blocked' ? 'it has a private address' : 'its host could not be looked up';
      logger.warn(`[MCP][${serverName}] OAuth ${field} ${origin} was refused because ${reason}`);
      throw new MCPDomainNotAllowedError(origin, getAddressRule('mcpSettings.allowedAddresses'));
    }
  }
}

/**
 * Inspects MCP servers to discover their metadata, capabilities, and tools.
 * Connects to servers and populates configuration with OAuth requirements,
 * server instructions, capabilities, and available tools.
 */
export class MCPServerInspector {
  private constructor(
    private readonly serverName: string,
    private readonly config: t.ParsedServerConfig,
    private connection: MCPConnection | undefined,
    private readonly useSSRFProtection: boolean = false,
    private readonly allowedDomains?: string[] | null,
    private readonly allowedAddresses?: string[] | null,
    private readonly programs?: t.ProgramStarter,
  ) {}

  /**
   * Inspects a server and returns an enriched configuration with metadata.
   * Detects OAuth requirements and fetches server capabilities.
   * @param serverName - The name of the server (used for tool function naming)
   * @param rawConfig - The raw server configuration
   * @param connection - The MCP connection
   * @param allowedDomains - Optional list of allowed domains for remote transports
   * @param programs - Starts the program of a `stdio` server somewhere else than in this process
   * @returns A fully processed and enriched configuration with server metadata
   */
  public static async inspect(
    serverName: string,
    rawConfig: t.MCPOptions,
    connection?: MCPConnection,
    allowedDomains?: string[] | null,
    allowedAddresses?: string[] | null,
    programs?: t.ProgramStarter,
  ): Promise<t.ParsedServerConfig> {
    warnOnIneffectiveOptional(serverName, rawConfig);
    // Validate domain against allowlist BEFORE attempting connection
    const server: t.ParsedServerConfig = rawConfig;
    const refusal = await findMCPRefusal(rawConfig, allowedDomains, allowedAddresses);
    const domain = extractMCPServerDomain(rawConfig) ?? 'unknown';
    const pending = hasVariableHost(rawConfig, domain);
    if (refusal === 'domain' && !pending) {
      throw new MCPDomainNotAllowedError(domain);
    }
    /** A user gets one answer for both; an operator's server keeps its retry after a failed lookup. */
    const unknown = refusal === 'unresolved' && isUserSourced(server) && !pending;
    if (refusal === 'blocked' || unknown) {
      const reason =
        refusal === 'blocked' ? 'it has a private address' : 'its host could not be looked up';
      logger.warn(`[MCP][${serverName}] ${domain} was refused because ${reason}`);
      throw new MCPDomainNotAllowedError(domain, getAddressRule('mcpSettings.allowedAddresses'));
    }

    await assertAllowedOAuthEndpoints(serverName, server, allowedDomains, allowedAddresses);

    const useSSRFProtection = true;
    const start = Date.now();
    const inspector = new MCPServerInspector(
      serverName,
      rawConfig,
      connection,
      useSSRFProtection,
      allowedDomains,
      allowedAddresses,
      programs,
    );
    await inspector.inspectServer();
    inspector.config.initDuration = Date.now() - start;
    return inspector.config;
  }

  private async inspectServer(): Promise<void> {
    this.warnOnUnrestrictedRuntimeUrl();
    await this.detectOAuth();

    /** Startup inspection is catalog work with no chat request, so the chat-only
     *  headers come off before BOTH the eligibility gate and the probe. Left on,
     *  a `{{LIBRECHAT_BODY_*}}` placeholder there fails
     *  `hasRuntimeContextPlaceholders` and skips inspection altogether — the
     *  very outcome `requestHeaders` exists to avoid. */
    const catalogConfig = toCatalogConnectionConfig(this.config);
    if (
      this.config.startup !== false &&
      !this.config.requiresOAuth &&
      !hasCustomUserVars(this.config) &&
      // user-provided API key is supplied per-user at connect time; an unauthenticated
      // probe here would 401 against a bearer server and fail inspection
      this.config.apiKey?.source !== 'user' &&
      !hasRuntimeContextPlaceholders(catalogConfig) &&
      !this.config.obo
    ) {
      let tempConnection = false;
      if (!this.connection) {
        tempConnection = true;
        this.connection = await MCPConnectionFactory.create({
          serverConfig: catalogConfig,
          serverDefinition: this.config,
          serverName: this.serverName,
          dbSourced: isUserSourced(this.config),
          useSSRFProtection: this.useSSRFProtection,
          allowedDomains: this.allowedDomains,
          allowedAddresses: this.allowedAddresses,
          ...(this.programs && { programs: this.programs }),
        });
      }

      await Promise.allSettled([
        this.fetchServerInstructions(),
        this.fetchServerCapabilities(),
        this.fetchToolFunctions(),
      ]);

      if (tempConnection) await this.connection.disconnect();
    }
  }

  /**
   * Runtime placeholders in the URL make the resolved connection target partially
   * user/request-controlled. The resolved URL is validated against the domain
   * allowlist at request time, but without one only private-range SSRF protection
   * limits where it can point.
   */
  private warnOnUnrestrictedRuntimeUrl(): void {
    if (!hasRuntimeUrlPlaceholders(this.config)) return;
    if (Array.isArray(this.allowedDomains) && this.allowedDomains.length > 0) return;

    logger.warn(
      `[MCP][${this.serverName}] Server URL contains runtime placeholders but no domain allowlist is configured; ` +
        'the resolved URL is partially user/request-controlled. Set mcpSettings.allowedDomains to restrict targets.',
    );
  }

  private async detectOAuth(): Promise<void> {
    if (isDirectOpenIDBearerRecoveryEnabled(applyRequestHeaders(this.config))) {
      this.config.requiresOAuth = false;
      this.config.oauthMetadata = null;
      return;
    }
    if (this.config.requiresOAuth != null) return;
    if (this.config.url == null) {
      this.config.requiresOAuth = false;
      return;
    }
    if (this.config.oauth != null) {
      this.config.requiresOAuth = true;
      return;
    }
    if (hasRuntimeUrlPlaceholders(this.config)) return;
    if (this.config.startup === false) {
      this.config.requiresOAuth = false;
      return;
    }

    // API key auth (admin- or user-provided) is API-key, not OAuth, and OBO exchanges the
    // signed-in user's token at connect time. A credential-less probe of a bearer server
    // returns the same 401 challenge as an OAuth server, so detection would misclassify
    // it; trust the configured auth method.
    if (this.config.apiKey != null || this.config.obo != null) {
      this.config.requiresOAuth = false;
      return;
    }

    const result = await detectOAuthRequirement(
      this.config.url,
      this.allowedDomains,
      this.allowedAddresses,
      resolveServerProxy(this.config),
    );
    this.config.requiresOAuth = result.requiresOAuth;
    this.config.oauthMetadata = result.metadata;
  }

  private async fetchServerInstructions(): Promise<void> {
    if (isEnabled(this.config.serverInstructions)) {
      this.config.resolvedInstructions = this.connection!.getInstructions();
    }
  }

  private async fetchServerCapabilities(): Promise<void> {
    const capabilities = this.connection!.getServerCapabilities();
    this.config.capabilities = JSON.stringify(capabilities);
    const tools = await this.connection!.fetchTools();
    this.config.tools = tools
      .filter((tool) => isToolAllowed(tool.name, this.config.toolFilter))
      .map((tool) => tool.name)
      .join(', ');
  }

  private async fetchToolFunctions(): Promise<void> {
    this.config.toolFunctions = (
      await MCPServerInspector.getToolCatalog(
        this.serverName,
        this.connection!,
        undefined,
        undefined,
        this.config.toolFilter,
      )
    ).tools;
  }

  /**
   * Converts server tools to LibreChat-compatible tool functions format, keeping the ordering
   * reserved before the `tools/list` that produced them. App-level publishers need that
   * revision - a catalog write that cannot be ordered against concurrent replicas is dropped.
   * @param serverName - The name of the server
   * @param connection - The MCP connection
   * @param deadlineMs - Optional absolute deadline for tools/list pagination
   * @param signal - Optional abort signal for tools/list requests
   * @param toolFilter - Optional include/exclude filter applied to the server's tools
   */
  public static async getToolCatalog(
    serverName: string,
    connection: MCPConnection,
    deadlineMs?: number,
    signal?: AbortSignal,
    toolFilter?: t.MCPOptions['toolFilter'],
  ): Promise<{ tools: t.LCAvailableTools; publicationRevision?: string }> {
    const snapshot = await connection.fetchOrderedToolsSnapshot(deadlineMs, signal);
    if (!snapshot.complete) {
      throw new Error(`Incomplete tools/list snapshot for MCP server ${serverName}`);
    }
    const effectiveFilter = toolFilter ?? connection.toolFilter;
    const tools = snapshot.tools.filter((tool) => isToolAllowed(tool.name, effectiveFilter));

    const toolFunctions: t.LCAvailableTools = {};
    /** Model-facing key: must match the runtime instance name, which embeds
     *  the normalized server name (see `createToolInstance` in MCP.js). */
    const keyServerName = normalizeServerName(serverName);
    const keyToolNames = stripServerNamePrefixes(
      tools.map((tool) => tool.name),
      keyServerName,
    );
    tools.forEach((tool) => {
      if (isToolHiddenFromModel(tool)) {
        return;
      }
      const keyToolName = keyToolNames.get(tool.name) ?? tool.name;
      const name = `${keyToolName}${Constants.mcp_delimiter}${keyServerName}`;
      toolFunctions[name] = {
        type: 'function',
        ...(keyToolName !== tool.name && { serverToolName: tool.name }),
        ['function']: {
          name,
          description: tool.description,
          // Normalize before persisting: resolves `$ref`s and strips
          // `$`-prefixed keywords (e.g. a spec-compliant `$schema`), which
          // MongoDB rejects as field names and would otherwise crash storage
          // of this `parameters` blob during server registration.
          parameters: normalizeJsonSchema(
            resolveJsonSchemaRefs(tool.inputSchema as Record<string, unknown>),
          ) as JsonSchemaType,
        },
      };
    });

    return { tools: toolFunctions, publicationRevision: snapshot.publicationRevision };
  }
}
