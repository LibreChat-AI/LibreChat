import { createHmac } from 'node:crypto';
import {
  logger,
  encryptV2,
  decryptV2,
  isRuntimeDisabled,
  type IUser,
  type TokenMethods,
  type TokenQuery,
  type IToken,
  type AppConfig,
  type PluginAuthMethods,
} from '@librechat/data-schemas';
import {
  Constants,
  Permissions,
  PermissionTypes,
  buildServerNameAliases,
} from 'librechat-data-provider';
import type { TScheduledOboTarget } from 'librechat-data-provider';
import type { FlowStateManager } from '../flow/manager';
import type { ParsedServerConfig } from '../mcp/types';
import type { HostUpstreamTokenProviderResolver } from './mcp';
import type { UpstreamTokenTarget } from '../mcp/oauth/obo';
import type { CheckAccessParams } from '../middleware/access';
import type { RequirementDeps } from '../agents/authority/requirements';
import type { GetAppConfigOptions } from '../app/service';
import { OboTokenResolutionError, isRetryableOboExchangeError } from '../mcp/oauth/obo';
import {
  normalizeExpiresIn,
  getTokenExpiresAtMs,
  getSkewedTokenExpiresAtMs,
  DEFAULT_OAUTH_TOKEN_TTL_SECONDS,
} from '../oauth/expiry';
import { resolveRequirements } from '../agents/authority/requirements';
import { getMissingCustomUserVars, splitMCPToolKey } from '../mcp/utils';
import { processMCPEnv } from '../utils/env';
import { getAppConfigOptionsFromUser } from '../app/service';
import { checkAccess } from '../middleware/access';
import { getPluginAuthMap } from '../agents/auth';
import { getSafeErrorMetadata } from '../utils/errors';
import { isEnabled } from '../utils/common';

/** Stored apart from direct MCP OAuth tokens: a scheduled grant is never a login credential. */
export const SCHEDULED_OBO_TOKEN_TYPE = 'scheduled_obo';

const SCHEDULED_OBO_IDENTIFIER_PREFIX = 'schedule-obo:';
const OBO_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const DEFAULT_REFRESH_TOKEN_TTL_SECONDS = 365 * 24 * 60 * 60;
const ACCESS_TOKEN_REFRESH_MARGIN_MS = 45_000;
const LEASE_OPTIONS = { leaseMs: 60_000, waitMs: 30_000 };

export interface ScheduleGrantRow {
  id: string;
  user: string | { toString(): string };
  tenantId?: string;
  agent_id: string;
  enabled: boolean;
  configRevision?: number;
}

export interface OpenIdConfig {
  clientMetadata: () => { client_id?: string };
  serverMetadata: () => {
    issuer?: string;
    token_endpoint?: string;
    authorization_endpoint?: string;
  };
}

export interface GrantResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number | string;
  refresh_token_expires_in?: number | string;
  scope?: string;
}

/** Target chosen by the host for one scheduled OBO credential. */
export interface ScheduledOboGrantTarget {
  readonly mcpServer: string;
  readonly scopes: string;
  readonly url: string;
}

/** OAuth provider returned by a host override for one scheduled OBO target. */
export interface ScheduledOboGrantProvider {
  readonly clientId: string;
  readonly issuer: string;
  readonly tokenEndpoint: string;
  readonly authorizationEndpoint: string;
  readonly exchange: (assertion: string, scopes: string) => Promise<GrantResponse>;
  readonly refresh: (
    refreshToken: string,
    scopes: string,
    signal?: AbortSignal,
  ) => Promise<GrantResponse>;
}

/**
 * Selects an OAuth client for one target. Returning null or undefined falls back to the default
 * provider built from `getOpenIdConfig()`.
 */
export type GetScheduledOboGrantProvider = (
  target: ScheduledOboGrantTarget,
) =>
  | ScheduledOboGrantProvider
  | null
  | undefined
  | Promise<ScheduledOboGrantProvider | null | undefined>;

interface StoredGrant {
  version: 1;
  access_token: string;
  expires_at: number;
  refresh_token: string;
  refresh_expires_at: number;
  scopes: string;
  server_url: string;
  openid_subject: string;
  openid_issuer: string;
  tenant_id: string;
  issuer: string;
  token_endpoint: string;
  client_id: string;
}

export interface ScheduledOboServiceDeps {
  /** Replica-stable key used to bind a previewed endpoint/scope pair to enrollment. */
  previewKey?: string;
  tokens: Pick<TokenMethods, 'findToken' | 'createToken' | 'updateToken' | 'deleteTokens'> & {
    listTokens: (query: TokenQuery) => Promise<IToken[]>;
  };
  flowManager: Pick<FlowStateManager<unknown>, 'acquireLease'>;
  getUser: (id: string) => Promise<IUser | null>;
  getSchedule: (id: string, userId: string) => Promise<ScheduleGrantRow | null>;
  isOwnerActive: (id: string) => Promise<boolean>;
  getAppConfig: (options: GetAppConfigOptions) => Promise<AppConfig | undefined>;
  ensureConfigServers: (
    config: NonNullable<AppConfig['mcpConfig']>,
  ) => Promise<Record<string, ParsedServerConfig>>;
  getServerConfigs: (
    userId: string,
    config: Record<string, ParsedServerConfig>,
    role?: string,
  ) => Promise<Record<string, ParsedServerConfig>>;
  findPluginAuthsByKeys: PluginAuthMethods['findPluginAuthsByKeys'];
  getRoleByName: CheckAccessParams['getRoleByName'];
  agentAccess: (agentId: string, user: IUser) => Promise<'ok' | 'missing' | 'forbidden'>;
  getOpenIdConfig: () => OpenIdConfig | null;
  /** Optional per-target provider override; absent, every target uses `getOpenIdConfig()`. */
  getGrantProvider?: GetScheduledOboGrantProvider;
  requestGrant: (
    config: OpenIdConfig,
    grantType: string,
    parameters: Record<string, string>,
    signal?: AbortSignal,
  ) => Promise<GrantResponse>;
  isOboConfigTrusted: (config: ParsedServerConfig) => Promise<boolean>;
  getAgentGraphNodes: RequirementDeps['getAgentGraphNodes'];
  resolveAgentGraphAccess: RequirementDeps['resolveAgentGraphAccess'];
  getModelsConfig: RequirementDeps['getModelsConfig'];
}

export interface ScheduledOboService {
  resolve: HostUpstreamTokenProviderResolver;
  describeSchedule: (userId: string, scheduleId: string) => Promise<TScheduledOboTarget[]>;
  enroll: (
    userId: string,
    scheduleId: string,
    serverName: string,
    accessToken: string,
    expectedScopes: string,
    expectedBinding: string,
  ) => Promise<void>;
  revoke: (userId: string, scheduleId: string, serverName: string) => Promise<void>;
  purgeSchedule: (userId: string, scheduleId: string) => Promise<void>;
  listEnrolled: (userId: string) => Promise<Record<string, string[]>>;
}

interface ResolvedTarget {
  server: string;
  url: string;
  displayUrl: string;
  scopes: string;
}

interface AuthorizedRead {
  user: IUser;
  config: ParsedServerConfig;
  provider: ScheduledOboGrantProvider;
}

function missingGrant(): OboTokenResolutionError {
  return new OboTokenResolutionError(
    'missing_upstream_provider',
    'Authorize this OBO server separately for this schedule before unattended use.',
  );
}

function tenantOf(value: { tenantId?: string | null }): string | null {
  return value.tenantId ?? null;
}

function identifierFor(scheduleId: string, serverName: string): string {
  return `${SCHEDULED_OBO_IDENTIFIER_PREFIX}${scheduleId}:${serverName}`;
}

function parseIdentifier(identifier?: string): { scheduleId: string; serverName: string } | null {
  if (!identifier?.startsWith(SCHEDULED_OBO_IDENTIFIER_PREFIX)) return null;
  const rest = identifier.slice(SCHEDULED_OBO_IDENTIFIER_PREFIX.length);
  const separator = rest.indexOf(':');
  if (separator < 1) return null;
  const serverName = rest.slice(separator + 1);
  return serverName ? { scheduleId: rest.slice(0, separator), serverName } : null;
}

function scheduleLeaseId(userId: string, scheduleId: string, tenantId?: string | null): string {
  return JSON.stringify(['scheduled-obo-schedule', tenantId ?? '', userId, scheduleId]);
}

function grantLeaseId(
  userId: string,
  scheduleId: string,
  serverName: string,
  tenantId?: string | null,
): string {
  return JSON.stringify(['scheduled-obo-grant', tenantId ?? '', userId, scheduleId, serverName]);
}

function getJwtExpiryMs(token?: string): number | null {
  if (!token) return null;
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      exp?: unknown;
    };
    return typeof parsed.exp === 'number' && Number.isFinite(parsed.exp) ? parsed.exp * 1000 : null;
  } catch {
    return null;
  }
}

function accessTokenExpiresAt(response: GrantResponse, now: number): number {
  const expiresIn = normalizeExpiresIn(response.expires_in);
  const declared =
    expiresIn != null
      ? getTokenExpiresAtMs({ expiresIn, fallbackSeconds: 0, now })
      : (getJwtExpiryMs(response.access_token) ??
        getTokenExpiresAtMs({ fallbackSeconds: DEFAULT_OAUTH_TOKEN_TTL_SECONDS, now }));
  const usableUntil = getSkewedTokenExpiresAtMs(declared, now);
  if (usableUntil <= now) {
    throw new Error('The identity provider returned an unusable token lifetime.');
  }
  return usableUntil;
}

function refreshTokenExpiresAt(
  response: GrantResponse,
  previous: number | undefined,
  now: number,
): number {
  const expiresIn = normalizeExpiresIn(response.refresh_token_expires_in);
  if (expiresIn != null) {
    if (expiresIn <= 0) throw new Error('The identity provider returned an expired refresh grant.');
    return now + expiresIn * 1000;
  }
  if (response.refresh_token || previous == null) {
    return now + DEFAULT_REFRESH_TOKEN_TTL_SECONDS * 1000;
  }
  return previous;
}

function oauthErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as { error?: unknown; code?: unknown };
  if (typeof candidate.error === 'string') return candidate.error;
  if (typeof candidate.code === 'string' && !/^[A-Z0-9_]+$/.test(candidate.code)) {
    return candidate.code;
  }
  if (typeof candidate.code === 'string' && candidate.code.toLowerCase() === candidate.code) {
    return candidate.code;
  }
  return undefined;
}

const PERMANENT_REFRESH_ERRORS = new Set([
  'invalid_grant',
  'invalid_client',
  'unauthorized_client',
  'unsupported_grant_type',
  'invalid_request',
  'invalid_scope',
  'invalid_target',
  'access_denied',
]);

function retryableRefreshFailure(error: unknown): OboTokenResolutionError {
  return new OboTokenResolutionError(
    'session_refresh_failed',
    'Temporary scheduled OBO grant refresh failure.',
    true,
    error,
  );
}

/** Resolve the exact destination using the runtime's user/custom-variable rules. */
function resolveDestination(
  server: ParsedServerConfig,
  user: IUser,
  customUserVars?: Record<string, string>,
  preview = false,
): { url: string; displayUrl?: string } {
  if (
    !server.url ||
    /\{\{LIBRECHAT_(?:BODY_|OPENID_|GRAPH_)/.test(server.url) ||
    getMissingCustomUserVars(
      server as Parameters<typeof getMissingCustomUserVars>[0],
      customUserVars,
    ).length > 0
  ) {
    throw missingGrant();
  }
  const resolved = processMCPEnv({
    options: { type: 'streamable-http', url: server.url, dbId: server.dbId, source: server.source },
    user,
    customUserVars,
  });
  if (!('url' in resolved) || !resolved.url || /\{\{|\$\{/.test(resolved.url)) {
    throw missingGrant();
  }
  let endpoint: URL;
  try {
    endpoint = new URL(resolved.url);
  } catch {
    throw missingGrant();
  }
  if (
    !['https:', 'http:', 'wss:', 'ws:'].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password
  ) {
    throw missingGrant();
  }
  if (!preview) return { url: resolved.url };
  const displayVariables = Object.fromEntries(
    Object.entries(customUserVars ?? {}).map(([name, value]) => [
      name,
      server.customUserVars?.[name]?.sensitive === false ? value : '[redacted]',
    ]),
  );
  const display = processMCPEnv({
    options: {
      type: 'streamable-http',
      url: server.url.replace(/\$\{[^}]+\}/g, '[redacted]'),
      dbId: server.dbId,
      source: server.source,
    },
    user,
    customUserVars: displayVariables,
  });
  const displayUrl =
    'url' in display && display.url ? display.url.replace(/[?#].*$/, '[redacted]') : '[redacted]';
  return { url: resolved.url, displayUrl };
}

export function createScheduledOboService(deps: ScheduledOboServiceDeps): ScheduledOboService {
  const { tokens } = deps;

  const previewBinding = (
    userId: string,
    schedule: ScheduleGrantRow,
    serverName: string,
    url: string,
    scopes: string,
  ): string => {
    if (!deps.previewKey) throw missingGrant();
    return createHmac('sha256', deps.previewKey)
      .update(
        JSON.stringify([
          'scheduled-obo-preview-v1',
          userId,
          schedule.tenantId ?? '',
          schedule.id,
          schedule.agent_id,
          schedule.configRevision ?? 0,
          serverName,
          url,
          scopes,
        ]),
      )
      .digest('hex');
  };

  const defaultProvider = (): ScheduledOboGrantProvider | null => {
    const config = deps.getOpenIdConfig();
    if (!config) return null;
    const issuer = config.serverMetadata();
    const clientId = config.clientMetadata().client_id;
    if (!clientId || !issuer.issuer || !issuer.token_endpoint || !issuer.authorization_endpoint) {
      return null;
    }
    return {
      clientId,
      issuer: issuer.issuer,
      tokenEndpoint: issuer.token_endpoint,
      authorizationEndpoint: issuer.authorization_endpoint,
      exchange: (assertion, scopes) =>
        deps.requestGrant(config, OBO_EXCHANGE_GRANT, {
          scope: scopes,
          assertion,
          requested_token_use: 'on_behalf_of',
        }),
      refresh: (refreshToken, scopes, signal) =>
        deps.requestGrant(
          config,
          'refresh_token',
          { refresh_token: refreshToken, scope: scopes },
          signal,
        ),
    };
  };

  const getProvider = async (
    target: ScheduledOboGrantTarget,
  ): Promise<ScheduledOboGrantProvider | null> => {
    if (!deps.getGrantProvider) return defaultProvider();
    let provider: ScheduledOboGrantProvider | null | undefined;
    try {
      provider = await deps.getGrantProvider(Object.freeze({ ...target }));
    } catch (error) {
      throw retryableRefreshFailure(error);
    }
    if (provider == null) return defaultProvider();
    if (
      !provider.clientId ||
      !provider.issuer ||
      !provider.tokenEndpoint ||
      !provider.authorizationEndpoint ||
      typeof provider.exchange !== 'function' ||
      typeof provider.refresh !== 'function'
    ) {
      return null;
    }
    return provider;
  };

  const getEffectiveConfig = async (user: IUser) => {
    const appConfig = await deps.getAppConfig({
      ...getAppConfigOptionsFromUser(user),
      failClosed: true,
    });
    if (!appConfig) throw new Error('Principal MCP configuration is unavailable');
    return appConfig;
  };

  const getPolicy = async (user: IUser, effective?: AppConfig) => {
    const [app, base] = await Promise.all([
      effective ? Promise.resolve(effective) : getEffectiveConfig(user),
      deps.getAppConfig({ baseOnly: true, failClosed: true }),
    ]);
    const policy = app?.interfaceConfig?.schedules;
    const active =
      base != null &&
      !isRuntimeDisabled(base.interfaceConfig?.schedules) &&
      !isEnabled(process.env.SCHEDULES_DISABLED) &&
      policy != null &&
      policy !== false &&
      (policy === true || policy.use !== false);
    return {
      enabled: active,
      oboServers: active && policy && typeof policy === 'object' ? (policy.oboServers ?? []) : [],
    };
  };

  const loadServer = async (
    user: IUser,
    serverName: string,
    appConfig?: AppConfig,
  ): Promise<ParsedServerConfig | undefined> => {
    const effective = appConfig ?? (await getEffectiveConfig(user));
    const raw = effective.mcpConfig?.[serverName];
    if (!raw) return undefined;
    const parsed = await deps.ensureConfigServers({ [serverName]: raw });
    const server = (await deps.getServerConfigs(user.id, parsed, user.role))[serverName];
    if (!server) return undefined;
    const key = `${Constants.mcp_prefix}${serverName}`;
    const auth = await getPluginAuthMap({
      userId: user.id,
      pluginKeys: [key],
      findPluginAuthsByKeys: deps.findPluginAuthsByKeys,
      throwError: false,
    });
    const destination = resolveDestination(server, user, auth[key], false);
    return { ...server, url: destination.url };
  };

  const isEligibleServer = async (config: ParsedServerConfig | undefined) => {
    if (!config?.obo?.scopes || !config.url) return false;
    if (config.source === 'user' || (config.dbId && config.source !== 'config')) return false;
    try {
      return await deps.isOboConfigTrusted(config);
    } catch {
      return false;
    }
  };

  const resolveTargets = async (
    user: IUser,
    schedule: ScheduleGrantRow,
    preview: boolean,
  ): Promise<ResolvedTarget[]> => {
    const appConfig = await getEffectiveConfig(user);
    const policy = await getPolicy(user, appConfig);
    if (!policy.enabled || policy.oboServers.length === 0) return [];
    const allowed = new Set(policy.oboServers);
    const raw = appConfig.mcpConfig ?? {};
    const rawNames = Object.keys(raw);
    const requirements = await resolveRequirements(
      schedule.agent_id,
      user,
      {
        getAgentGraphNodes: deps.getAgentGraphNodes,
        resolveAgentGraphAccess: deps.resolveAgentGraphAccess,
        getModelsConfig: deps.getModelsConfig,
      },
      async () => appConfig,
    );
    const aliases = buildServerNameAliases(rawNames);
    for (const hint of requirements.serverHints) {
      if (!aliases.has(hint)) aliases.set(hint, hint);
    }
    const candidates = [...rawNames, ...aliases.keys(), ...requirements.serverHints];
    const selected = new Set<string>();
    const select = (alias: string | undefined) => {
      if (!alias) return;
      const name = raw[alias] ? alias : (aliases.get(alias) ?? alias);
      if (raw[name] && allowed.has(name)) selected.add(name);
    };
    for (const { name: tool } of requirements.tools) {
      if (
        !tool.includes(Constants.mcp_delimiter) ||
        tool.startsWith(`${Constants.mcp_server}${Constants.mcp_delimiter}`)
      ) {
        continue;
      }
      const [, alias] = splitMCPToolKey(tool, candidates);
      select(alias);
    }
    for (const hint of requirements.serverHints) select(hint);
    if (selected.size === 0) return [];

    const selectedRaw = Object.fromEntries(
      Object.entries(raw).filter(([name]) => selected.has(name)),
    );
    const ensured = await deps.ensureConfigServers(selectedRaw);
    const servers = await deps.getServerConfigs(user.id, ensured, user.role);
    const pluginKeys = [...selected].map((name) => `${Constants.mcp_prefix}${name}`);
    const auth = await getPluginAuthMap({
      userId: user.id,
      pluginKeys,
      findPluginAuthsByKeys: deps.findPluginAuthsByKeys,
      throwError: false,
    });

    const targets: ResolvedTarget[] = [];
    for (const serverName of selected) {
      const config = servers[serverName];
      if (!config || !(await isEligibleServer(config))) continue;
      try {
        const destination = resolveDestination(
          config,
          user,
          auth[`${Constants.mcp_prefix}${serverName}`],
          preview,
        );
        targets.push({
          server: serverName,
          url: destination.url,
          displayUrl: destination.displayUrl ?? destination.url,
          scopes: config.obo!.scopes,
        });
      } catch (error) {
        if (preview || error instanceof OboTokenResolutionError) continue;
        throw error;
      }
    }
    return targets;
  };

  const validate = async ({
    userId,
    context,
    target,
    stage,
    manual,
    allowDisabled = false,
  }: {
    userId: string;
    context: {
      scheduleId: string;
      ownerId: string;
      tenantId?: string;
      agentId: string;
      invocationMode: 'delegated';
    };
    target: UpstreamTokenTarget;
    stage?: 'activation' | 'invoke' | 'resume';
    manual?: boolean;
    allowDisabled?: boolean;
  }): Promise<AuthorizedRead> => {
    if (context.ownerId !== userId || context.invocationMode !== 'delegated') throw missingGrant();
    if (!target.url) throw missingGrant();
    const [user, schedule, ownerActive] = await Promise.all([
      deps.getUser(userId),
      deps.getSchedule(context.scheduleId, userId),
      deps.isOwnerActive(userId),
    ]);
    if (
      !ownerActive ||
      !user ||
      !schedule ||
      String(schedule.user) !== userId ||
      schedule.id !== context.scheduleId ||
      tenantOf(user) !== tenantOf(context) ||
      tenantOf(schedule) !== tenantOf(context) ||
      schedule.agent_id !== context.agentId ||
      !user.openidId ||
      !user.openidIssuer
    ) {
      throw missingGrant();
    }
    if (user.id && user.id !== userId) throw missingGrant();
    user.id = userId;
    if (!schedule.enabled && !allowDisabled && stage !== 'activation' && manual !== true) {
      throw missingGrant();
    }
    const roleLookup = user.role ? deps.getRoleByName(user.role) : Promise.resolve(null);
    const getRoleByName: typeof deps.getRoleByName = () => roleLookup;
    const policy = await getPolicy(user);
    if (!policy.enabled || !policy.oboServers.includes(target.mcpServer)) throw missingGrant();
    const [mcpAccess, scheduleAccess, agentAccess, rootAccess] = await Promise.all([
      checkAccess({
        user,
        permissionType: PermissionTypes.MCP_SERVERS,
        permissions: [Permissions.USE],
        getRoleByName,
      }),
      checkAccess({
        user,
        permissionType: PermissionTypes.SCHEDULES,
        permissions: [Permissions.USE],
        getRoleByName,
      }),
      checkAccess({
        user,
        permissionType: PermissionTypes.AGENTS,
        permissions: [Permissions.USE],
        getRoleByName,
      }),
      deps.agentAccess(context.agentId, user),
    ]);
    if (!mcpAccess || !scheduleAccess || !agentAccess || rootAccess !== 'ok') throw missingGrant();
    const config = await loadServer(user, target.mcpServer);
    if (
      !config ||
      config.obo?.scopes !== target.scopes ||
      config.url !== target.url ||
      !(await isEligibleServer(config))
    ) {
      throw missingGrant();
    }
    const provider = await getProvider({
      mcpServer: target.mcpServer,
      scopes: target.scopes,
      url: target.url,
    });
    if (!provider) throw missingGrant();
    return { user, config, provider };
  };

  const bindingOf = (
    user: IUser,
    config: ParsedServerConfig,
    provider: ScheduledOboGrantProvider,
  ) => ({
    server_url: config.url!,
    scopes: config.obo!.scopes,
    openid_subject: user.openidId!,
    openid_issuer: user.openidIssuer!,
    tenant_id: user.tenantId ?? '',
    issuer: provider.issuer,
    token_endpoint: provider.tokenEndpoint,
    client_id: provider.clientId,
  });

  const matchesBinding = (grant: StoredGrant, binding: ReturnType<typeof bindingOf>): boolean =>
    grant.server_url === binding.server_url &&
    grant.scopes === binding.scopes &&
    grant.openid_subject === binding.openid_subject &&
    grant.openid_issuer === binding.openid_issuer &&
    grant.tenant_id === binding.tenant_id &&
    grant.issuer === binding.issuer &&
    grant.token_endpoint === binding.token_endpoint &&
    grant.client_id === binding.client_id;

  const loadGrant = async (
    userId: string,
    scheduleId: string,
    serverName: string,
  ): Promise<{ record: { token: string }; grant: StoredGrant } | null> => {
    const identifier = identifierFor(scheduleId, serverName);
    const record = await tokens.findToken({
      userId,
      type: SCHEDULED_OBO_TOKEN_TYPE,
      identifier,
    });
    if (!record) return null;
    let parsed: StoredGrant;
    try {
      parsed = JSON.parse(await decryptV2(record.token)) as StoredGrant;
    } catch (error) {
      logger.warn(
        '[schedules] scheduled OBO grant could not be decrypted',
        getSafeErrorMetadata(error),
      );
      throw retryableRefreshFailure(error);
    }
    if (
      parsed?.version !== 1 ||
      typeof parsed.access_token !== 'string' ||
      typeof parsed.refresh_token !== 'string' ||
      typeof parsed.expires_at !== 'number' ||
      typeof parsed.refresh_expires_at !== 'number' ||
      typeof parsed.server_url !== 'string' ||
      typeof parsed.scopes !== 'string'
    ) {
      throw retryableRefreshFailure(new Error('Malformed scheduled OBO grant'));
    }
    return { record, grant: parsed };
  };

  const persistGrant = async ({
    userId,
    tenantId,
    scheduleId,
    serverName,
    grant,
    existing,
  }: {
    userId: string;
    tenantId?: string;
    scheduleId: string;
    serverName: string;
    grant: StoredGrant;
    existing?: { token: string } | null;
  }): Promise<void> => {
    const identifier = identifierFor(scheduleId, serverName);
    const encrypted = await encryptV2(JSON.stringify(grant));
    const remainingSeconds = Math.floor((grant.refresh_expires_at - Date.now()) / 1000);
    if (remainingSeconds <= 0) throw missingGrant();
    if (existing) {
      const updated = await tokens.updateToken(
        { userId, type: SCHEDULED_OBO_TOKEN_TYPE, identifier, token: existing.token },
        {
          token: encrypted,
          expiresAt: new Date(grant.refresh_expires_at),
          metadata: { version: 1 },
        },
      );
      if (!updated) throw retryableRefreshFailure(new Error('Scheduled OBO grant changed'));
      return;
    }
    await tokens.createToken({
      userId,
      tenantId,
      type: SCHEDULED_OBO_TOKEN_TYPE,
      identifier,
      token: encrypted,
      expiresIn: remainingSeconds,
      metadata: { version: 1 },
    });
  };

  const readGrant = async (
    userId: string,
    context: {
      scheduleId: string;
      ownerId: string;
      tenantId?: string;
      agentId: string;
      invocationMode: 'delegated';
    },
    target: UpstreamTokenTarget,
    options: {
      forceRefresh?: boolean;
      stage?: 'activation' | 'invoke' | 'resume';
      manual?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ access_token: string; expires_at: number }> => {
    const authorized = await validate({
      userId,
      context,
      target,
      stage: options.stage,
      manual: options.manual,
    });
    const binding = bindingOf(authorized.user, authorized.config, authorized.provider);
    const loaded = await loadGrant(userId, context.scheduleId, target.mcpServer);
    if (!loaded || !matchesBinding(loaded.grant, binding)) throw missingGrant();
    if (
      !options.forceRefresh &&
      loaded.grant.expires_at - ACCESS_TOKEN_REFRESH_MARGIN_MS > Date.now()
    ) {
      return { access_token: loaded.grant.access_token, expires_at: loaded.grant.expires_at };
    }

    const lease = await deps.flowManager.acquireLease(
      grantLeaseId(userId, context.scheduleId, target.mcpServer, context.tenantId),
      LEASE_OPTIONS,
    );
    if (!lease) throw retryableRefreshFailure(new Error('Scheduled OBO grant is busy'));
    try {
      options.signal?.throwIfAborted();
      const currentAuth = await validate({
        userId,
        context,
        target,
        stage: options.stage,
        manual: options.manual,
      });
      const currentBinding = bindingOf(currentAuth.user, currentAuth.config, currentAuth.provider);
      if (!matchesBinding(loaded.grant, currentBinding)) throw missingGrant();
      const current = await loadGrant(userId, context.scheduleId, target.mcpServer);
      if (!current || !matchesBinding(current.grant, currentBinding)) throw missingGrant();
      if (
        !options.forceRefresh &&
        current.grant.expires_at - ACCESS_TOKEN_REFRESH_MARGIN_MS > Date.now()
      ) {
        return { access_token: current.grant.access_token, expires_at: current.grant.expires_at };
      }

      const now = Date.now();
      let response: GrantResponse;
      try {
        response = await currentAuth.provider.refresh(
          current.grant.refresh_token,
          target.scopes,
          options.signal,
        );
      } catch (error) {
        options.signal?.throwIfAborted();
        if (isRetryableOboExchangeError(error)) throw retryableRefreshFailure(error);
        const code = oauthErrorCode(error);
        if (code && PERMANENT_REFRESH_ERRORS.has(code)) {
          await tokens.deleteTokens({
            userId,
            type: SCHEDULED_OBO_TOKEN_TYPE,
            identifier: identifierFor(context.scheduleId, target.mcpServer),
            token: current.record.token,
          });
          throw missingGrant();
        }
        throw retryableRefreshFailure(error);
      }
      options.signal?.throwIfAborted();
      let expiresAt: number;
      let refreshExpiresAt: number;
      try {
        if (!response.access_token) throw new Error('No access token returned');
        expiresAt = accessTokenExpiresAt(response, now);
        refreshExpiresAt = refreshTokenExpiresAt(response, current.grant.refresh_expires_at, now);
      } catch {
        await tokens.deleteTokens({
          userId,
          type: SCHEDULED_OBO_TOKEN_TYPE,
          identifier: identifierFor(context.scheduleId, target.mcpServer),
          token: current.record.token,
        });
        throw missingGrant();
      }
      const nextGrant: StoredGrant = {
        ...current.grant,
        access_token: response.access_token,
        expires_at: expiresAt,
        refresh_token: response.refresh_token ?? current.grant.refresh_token,
        refresh_expires_at: refreshExpiresAt,
      };
      // Re-check the current policy before persisting or returning a renewed credential.
      const finalAuth = await validate({
        userId,
        context,
        target,
        stage: options.stage,
        manual: options.manual,
      });
      if (
        !matchesBinding(nextGrant, bindingOf(finalAuth.user, finalAuth.config, finalAuth.provider))
      ) {
        throw missingGrant();
      }
      await persistGrant({
        userId,
        tenantId: currentAuth.user.tenantId,
        scheduleId: context.scheduleId,
        serverName: target.mcpServer,
        grant: nextGrant,
        existing: current.record,
      });
      return { access_token: nextGrant.access_token, expires_at: nextGrant.expires_at };
    } catch (error) {
      if (error instanceof OboTokenResolutionError) throw error;
      logger.warn('[schedules] scheduled OBO credential read failed', getSafeErrorMetadata(error));
      throw retryableRefreshFailure(error);
    } finally {
      await lease.release();
    }
  };

  const resolve: HostUpstreamTokenProviderResolver = async (
    user,
    { context, target, stage, manual } = {},
  ) => {
    if (!context || !target?.url || user.id !== context.ownerId) return undefined;
    return async ({ forceRefresh, signal } = {}) => {
      const result = await readGrant(user.id, context, target, {
        forceRefresh,
        stage,
        manual,
        signal,
      });
      return {
        scheduledObo: true,
        access_token: result.access_token,
        expires_at: Math.floor(result.expires_at / 1000),
      };
    };
  };

  const describeSchedule = async (
    userId: string,
    scheduleId: string,
  ): Promise<TScheduledOboTarget[]> => {
    if (!deps.previewKey || (!deps.getGrantProvider && !defaultProvider())) return [];
    const [user, schedule] = await Promise.all([
      deps.getUser(userId),
      deps.getSchedule(scheduleId, userId),
    ]);
    if (!user || !schedule || String(schedule.user) !== userId) throw missingGrant();
    if (user.id && user.id !== userId) throw missingGrant();
    user.id = userId;
    const targets = await resolveTargets(user, schedule, true);
    const enrolled = (await listEnrolled(userId))[scheduleId] ?? [];
    return targets.map((target) => ({
      server: target.server,
      url: target.displayUrl,
      scopes: target.scopes,
      binding: previewBinding(userId, schedule, target.server, target.url, target.scopes),
      enrolled: enrolled.includes(target.server),
    }));
  };

  const enroll = async (
    userId: string,
    scheduleId: string,
    serverName: string,
    accessToken: string,
    expectedScopes: string,
    expectedBinding: string,
  ): Promise<void> => {
    if (!deps.previewKey) throw missingGrant();
    const user = await deps.getUser(userId);
    const schedule = await deps.getSchedule(scheduleId, userId);
    if (
      !user ||
      !schedule ||
      String(schedule.user) !== userId ||
      (user.id && user.id !== userId) ||
      !user.openidId ||
      !user.openidIssuer ||
      !accessToken
    ) {
      throw missingGrant();
    }
    user.id = userId;
    const context = {
      scheduleId,
      ownerId: userId,
      tenantId: user.tenantId,
      agentId: schedule.agent_id,
      invocationMode: 'delegated' as const,
    };
    const scheduleLock = await deps.flowManager.acquireLease(
      scheduleLeaseId(userId, scheduleId, context.tenantId),
      LEASE_OPTIONS,
    );
    if (!scheduleLock) throw retryableRefreshFailure(new Error('Schedule OBO grant is busy'));
    try {
      const freshUser = await deps.getUser(userId);
      const freshSchedule = await deps.getSchedule(scheduleId, userId);
      if (
        !freshUser ||
        !freshSchedule ||
        String(freshSchedule.user) !== userId ||
        freshSchedule.agent_id !== schedule.agent_id ||
        freshSchedule.configRevision !== schedule.configRevision
      ) {
        throw missingGrant();
      }
      freshUser.id = userId;
      const targets = await resolveTargets(freshUser, freshSchedule, false);
      const target = targets.find((item) => item.server === serverName);
      if (
        !target ||
        target.scopes !== expectedScopes ||
        previewBinding(userId, freshSchedule, serverName, target.url, target.scopes) !==
          expectedBinding
      ) {
        throw missingGrant();
      }
      const authorized = await validate({
        userId,
        context,
        target: { mcpServer: serverName, scopes: target.scopes, url: target.url },
        allowDisabled: true,
      });
      const provider = authorized.provider;
      const grantLock = await deps.flowManager.acquireLease(
        grantLeaseId(userId, scheduleId, serverName, context.tenantId),
        LEASE_OPTIONS,
      );
      if (!grantLock) throw retryableRefreshFailure(new Error('OBO grant is busy'));
      try {
        // The exchange may consume a live assertion, so re-check preview drift and policy right
        // before contacting the identity provider.
        const checkedUser = await deps.getUser(userId);
        const checkedSchedule = await deps.getSchedule(scheduleId, userId);
        if (
          !checkedUser ||
          !checkedSchedule ||
          checkedSchedule.agent_id !== freshSchedule.agent_id ||
          checkedSchedule.configRevision !== freshSchedule.configRevision
        ) {
          throw missingGrant();
        }
        checkedUser.id = userId;
        const checkedTargets = await resolveTargets(checkedUser, checkedSchedule, false);
        const checked = checkedTargets.find((item) => item.server === serverName);
        if (
          !checked ||
          checked.url !== target.url ||
          checked.scopes !== target.scopes ||
          previewBinding(userId, checkedSchedule, serverName, checked.url, checked.scopes) !==
            expectedBinding
        ) {
          throw missingGrant();
        }
        let response: GrantResponse;
        try {
          response = await provider.exchange(accessToken, `${target.scopes} offline_access`);
        } catch (error) {
          if (isRetryableOboExchangeError(error)) {
            throw retryableRefreshFailure(error);
          }
          throw missingGrant();
        }
        const now = Date.now();
        let expiresAt: number;
        let refreshExpiresAt: number;
        try {
          if (!response.access_token || !response.refresh_token) {
            throw new Error('Provider did not issue an offline refresh grant');
          }
          expiresAt = accessTokenExpiresAt(response, now);
          refreshExpiresAt = refreshTokenExpiresAt(response, undefined, now);
        } catch {
          throw missingGrant();
        }
        const finalSchedule = await deps.getSchedule(scheduleId, userId);
        if (
          !finalSchedule ||
          finalSchedule.agent_id !== checkedSchedule.agent_id ||
          finalSchedule.configRevision !== checkedSchedule.configRevision
        ) {
          throw missingGrant();
        }
        const finalTargets = await resolveTargets(checkedUser, finalSchedule, false);
        const finalTarget = finalTargets.find((item) => item.server === serverName);
        if (
          !finalTarget ||
          finalTarget.url !== target.url ||
          finalTarget.scopes !== target.scopes
        ) {
          throw missingGrant();
        }
        const binding = bindingOf(authorized.user, authorized.config, authorized.provider);
        const grant: StoredGrant = {
          version: 1,
          access_token: response.access_token,
          expires_at: expiresAt,
          refresh_token: response.refresh_token,
          refresh_expires_at: refreshExpiresAt,
          ...binding,
        };
        const existing = await tokens.findToken({
          userId,
          type: SCHEDULED_OBO_TOKEN_TYPE,
          identifier: identifierFor(scheduleId, serverName),
        });
        await persistGrant({
          userId,
          tenantId: authorized.user.tenantId,
          scheduleId,
          serverName,
          grant,
          existing: existing ? { token: existing.token } : null,
        });
      } finally {
        await grantLock.release();
      }
    } finally {
      await scheduleLock.release();
    }
  };

  const revoke = async (userId: string, scheduleId: string, serverName: string): Promise<void> => {
    const schedule = await deps.getSchedule(scheduleId, userId);
    if (!schedule || String(schedule.user) !== userId) throw missingGrant();
    const scheduleLock = await deps.flowManager.acquireLease(
      scheduleLeaseId(userId, scheduleId, schedule.tenantId),
      LEASE_OPTIONS,
    );
    if (!scheduleLock) throw retryableRefreshFailure(new Error('Schedule OBO grant is busy'));
    try {
      const grantLock = await deps.flowManager.acquireLease(
        grantLeaseId(userId, scheduleId, serverName, schedule.tenantId),
        LEASE_OPTIONS,
      );
      if (!grantLock) throw retryableRefreshFailure(new Error('OBO grant is busy'));
      try {
        await tokens.deleteTokens({
          userId,
          type: SCHEDULED_OBO_TOKEN_TYPE,
          identifier: identifierFor(scheduleId, serverName),
        });
      } finally {
        await grantLock.release();
      }
    } finally {
      await scheduleLock.release();
    }
  };

  const listEnrolled = async (userId: string): Promise<Record<string, string[]>> => {
    const records = await tokens.listTokens({
      userId,
      type: SCHEDULED_OBO_TOKEN_TYPE,
      identifier: /^schedule-obo:/,
    });
    const grants: Record<string, string[]> = Object.create(null);
    for (const record of records) {
      const parsed = parseIdentifier(record.identifier);
      if (!parsed) continue;
      if (!grants[parsed.scheduleId]?.includes(parsed.serverName)) {
        (grants[parsed.scheduleId] ??= []).push(parsed.serverName);
      }
    }
    return grants;
  };

  const purgeSchedule = async (userId: string, scheduleId: string): Promise<void> => {
    const user = await deps.getUser(userId);
    const tenantId = user?.tenantId;
    const scheduleLock = await deps.flowManager.acquireLease(
      scheduleLeaseId(userId, scheduleId, tenantId),
      LEASE_OPTIONS,
    );
    if (!scheduleLock) throw retryableRefreshFailure(new Error('Schedule OBO grant is busy'));
    try {
      const records = await tokens.listTokens({
        userId,
        type: SCHEDULED_OBO_TOKEN_TYPE,
        identifier: /^schedule-obo:/,
      });
      for (const record of records) {
        const parsed = parseIdentifier(record.identifier);
        if (!parsed || parsed.scheduleId !== scheduleId) continue;
        const grantLock = await deps.flowManager.acquireLease(
          grantLeaseId(userId, scheduleId, parsed.serverName, tenantId),
          LEASE_OPTIONS,
        );
        if (!grantLock) throw retryableRefreshFailure(new Error('OBO grant is busy'));
        try {
          await tokens.deleteTokens({
            userId,
            type: SCHEDULED_OBO_TOKEN_TYPE,
            identifier: record.identifier,
          });
        } finally {
          await grantLock.release();
        }
      }
    } finally {
      await scheduleLock.release();
    }
  };

  return {
    resolve,
    describeSchedule,
    enroll,
    revoke,
    purgeSchedule,
    listEnrolled,
  };
}
