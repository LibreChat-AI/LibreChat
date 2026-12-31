import pick from 'lodash/pick';
import { isDeepStrictEqual } from 'node:util';
import { logger } from '@librechat/data-schemas';
import { isInputRequiredResult } from '@modelcontextprotocol/client';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import {
  Constants,
  Permissions,
  PermissionTypes,
  stripAgentIdSuffix,
  DEFAULT_MCP_APPS_POLICY,
  resolveMCPFileTransferPolicy,
} from 'librechat-data-provider';
import type {
  RunGrantIdentity,
  TMCPAppsPolicy,
  TMCPFileTransferConfig,
} from 'librechat-data-provider';
import type { PluginAuthMethods, TokenMethods, IUser } from '@librechat/data-schemas';
import type { RequestOptions } from '@modelcontextprotocol/client';
import type {
  MCPAppValidationContext,
  MCPAppOperationContext,
  MCPDirectContext,
  ConfirmAppTool,
  MCPDirectServer,
  MCPDirectTarget,
  MCPToolHints,
} from './apps';
import type {
  OboTokenResolver,
  OboTrustChecker,
  UpstreamTokenProvider,
  UpstreamTokenProviderResolver,
} from '~/mcp/oauth/obo';
import type {
  MCPFileDestinationResolver,
  MCPFileTransferMimeDetector,
  MCPFileTransferSaver,
} from './fileTransfer';
import type { RunGrantInvocation } from '~/agents/authority/execution';
import type { ScheduledMCPBearerInvocation } from '~/schedules/bearer';
import type { ServerKeyReader } from '~/agents/credentials/server';
import type { MCPAppAgent, MCPAppScopeCheck } from './apps/scope';
import type { MCPClientCapabilityProfile } from './capabilities';
import type { AuthIdentityContext } from '~/utils/identity';
import type { Redactor } from '~/agents/credentials/redact';
import type { ExchangedTokens } from './oauth/exchange';
import type { GraphTokenResolver } from '~/utils/graph';
import type { FlowStateManager } from '~/flow/manager';
import type { MCPQuestionAccess } from './questions';
import type { TurnUsage } from '~/insights/record';
import type { MCPOAuthTokens } from './oauth';
import type { MCPResult } from './requests';
import type { KeptCallFlows } from './kept';
import type { RequestBody } from '~/types';
import type * as t from './types';
import {
  getMissingRuntimeBodyPlaceholderFields,
  toCatalogConnectionConfig,
  applyRequestHeaders,
  createDeadlineAbortSignal,
  canUseAppConnection,
  formatMCPServerInstructions,
  hasCustomUserVars,
  isOAuthServer,
  isToolAllowed,
  isUserSourced,
  requiresEphemeralUserConnection,
  requiresOAuthMachinery,
  requiresUserScopedConnection,
  resolveServerInstructions,
  waitUntilDeadline,
} from './utils';
import {
  followState,
  isAnswerNeeded,
  isMCPQuestion,
  toLinkRequest,
  toAnswerParams,
  toQuestionError,
  mayAskQuestions,
  assertLinksOpened,
  MCPQuestionError,
  MCPQuestionRefusedError,
  MCPQuestionDeclinedError,
} from './questions';
import {
  hasApps,
  canAnswer,
  withAnswers,
  getMCPConnectionPoolKey,
  getMCPUserConnectionPoolKey,
  MCP_APPS_CAPABILITY_PROFILE,
  resolveMCPClientCapabilityProfile,
  STANDARD_MCP_CAPABILITY_PROFILE,
} from './capabilities';
import {
  resolveScheduledMCPBearerConfig,
  requiresScheduledMCPBearerConnection,
  isScheduledMCPBearer,
  rejectScheduledMCPBearer,
  ScheduledMCPBearerError,
} from '~/schedules/bearer';
import {
  MCPAuthenticationRejectedError,
  isMCPTransportAuthenticationError,
  isAuthorizationRequired,
  isMCPInitializationError,
  createScheduledMCPTransportError,
} from './errors';
import {
  projectMCPAppRuntimeTarget,
  type MCPAppOrigin,
  type MCPAppBindingCodec,
  type MCPAppBindingSubject,
  type MCPAppRuntimeTarget,
} from './apps/binding';
import {
  isReplaced,
  exchangeAll,
  getServerToken,
  authorizeHeaders,
  getExchangedScopes,
  OboNotTrustedError,
} from './oauth/exchange';
import { assertToolApprovalTransportEpoch, getToolApprovalTransportCallId } from '~/tools/approval';
import { getMCPAppToolsPublicationGeneration, getMCPToolsChangedGeneration } from './toolsChanged';
import { mcpOptionsContainGraphTokenPlaceholder, preProcessGraphTokens } from '~/utils/graph';
import { resolveDirectOpenIDBearerConfig, usesDirectOpenIDBearerRecovery } from './openid';
import { getToolUiResourceUri, isToolHiddenFromApp, isToolHiddenFromModel } from './apps';
import { KeptCall, isKeptCall, dropKeptCall, endKeptCalls, answerKeptCall } from './kept';
import { DEFAULT_TOOL_TIMEOUT, RESET_ON_PROGRESS, withDeadline } from './deadline';
import { MCPAppOperationBudget, getMCPAppOperationLimits } from './apps/budget';
import { hasEmptyStringArg, omitEmptyOptionalToolArgs } from './arguments';
import { formatToolContent, selectResolvedAppResource } from './parsers';
import { MCPServersInitializer } from './registry/MCPServersInitializer';
import { withMCPRequestHeaders, withMCPRequestSignal } from './signal';
import { OBO_SETUP_HINT, OboTokenResolutionError } from '~/mcp/oauth';
import { createLazyOboUpstreamTokenProvider } from '~/mcp/oauth/obo';
import { MCPServerCatalogRecoveryTracker } from './catalog/recovery';
import { createMCPAppScope, isToolInAppScope } from './apps/scope';
import { MCPServerInspector } from './registry/MCPServerInspector';
import { MCPServersRegistry } from './registry/MCPServersRegistry';
import { RunGrantPolicyError } from '~/agents/authority/policy';
import { UserConnectionManager } from './UserConnectionManager';
import { ConnectionsRepository } from './ConnectionsRepository';
import { getServerSecrets } from '~/agents/credentials/server';
import { MCPConnectionFactory } from './MCPConnectionFactory';
import { processMCPEnv, isPluginSourced } from '~/utils/env';
import { createAuthIdentityContext } from '~/utils/identity';
import { createRedactor } from '~/agents/credentials/redact';
import { transferMCPToolResources } from './fileTransfer';
import { guardUnattendedOAuth } from './oauth/unattended';
import { getExchangeTarget } from '~/mcp/oauth/request';
import { OAuthLifecycleRelay } from './oauth/pending';
import { getMCPOAuthLeaseId } from './oauth/tokens';
import { ListingRefusals } from './catalog/refusal';
import { getMCPAgentConnectionKey } from './utils';
import { isOwnedAbortError } from '~/utils/errors';
import { markMCPToolResultError } from './status';
import { readTextKey } from '~/agents/host/keys';
import { withMCPAgentContext } from './request';
import { loadCurrentUserVars } from './auth';
import { MCPConnection } from './connection';
import { isEnabled } from '~/utils/common';
import { observeToolCall } from './usage';
import { mcpConfig } from './mcpConfig';
import { openServer } from './sealed';

function createOboToolCallErrorMessage(
  logPrefix: string,
  toolName: string,
  error: OboTokenResolutionError,
): string {
  let failureSuffix = 'Re-authenticate the user and retry.';

  if (error.retryable) {
    failureSuffix = 'Please retry.';
  } else if (error.reason === 'exchange_failed') {
    failureSuffix = 'Re-authenticate the user or verify the configured OBO scopes and retry.';
  } else if (error.reason === 'session_refresh_failed') {
    failureSuffix = 'Please sign in again.';
  } else if (error.reason === 'setup_required') {
    failureSuffix = OBO_SETUP_HINT;
  } else if (error.reason === 'missing_upstream_provider') {
    failureSuffix = 'Configure a renewable upstream credential provider before retrying.';
  }

  return `${logPrefix} ${error.userMessage} Cannot execute tool ${toolName}. ${failureSuffix}`;
}

class OAuthRecoveryTakeoverRequired extends Error {}

interface ToolHintsEntry {
  hints: Map<string, MCPToolHints>;
  isServerSilent: boolean;
}

/** Left out by MCP Apps, which have a connection of their own and take no `requestHeaders`. */
interface AppOperationOptions {
  config?: t.ParsedServerConfig;
  capabilityProfile?: MCPClientCapabilityProfile;
  oauthStart?: t.OAuthStartHandler;
  /** Asked before anything is sent, and once more, past the cache, after the server has refused. */
  exchange?: {
    getTokens: (forceRefresh: boolean) => Promise<ExchangedTokens>;
    /** For the connection itself, if this operation is the one that has to make it. */
    connect: Pick<
      Parameters<MCPManager['getConnection']>[0],
      'oboTokenResolver' | 'oboTrustChecker' | 'oboIdentityContext'
    >;
  };
}

type OAuthReconnectResult =
  | { connected: true }
  | {
      connected: false;
      error: unknown;
      oauthHandled: boolean;
      source?: t.OAuthHandledSource;
    };

const OAUTH_RECOVERY_RECONNECT_ATTEMPTS = 3;
const OAUTH_RECOVERY_RECONNECT_DELAY_MS = 2000;

function getDiscoveryAuthenticationKind(
  serverConfig: t.ParsedServerConfig,
  observedOAuthRequired = false,
): 'oauth' | 'obo' | 'server' {
  if (serverConfig.obo != null) {
    return 'obo';
  }
  return isOAuthServer(serverConfig) ||
    (observedOAuthRequired && serverConfig.requiresOAuth !== false)
    ? 'oauth'
    : 'server';
}

type ToolResult = MCPResult<'tools/call'>;

/** A change made for the person, unlike one connection that makes room for its own replacement. */
const isWholeTeardown = (
  options: Parameters<UserConnectionManager['disconnectUserConnection']>[2],
): boolean => options?.preservedCreation == null && options?.capabilityProfile == null;

/**
 * Centralized manager for MCP server connections and tool execution.
 * Extends UserConnectionManager to handle both app-level and user-specific connections.
 */
export class MCPManager extends UserConnectionManager {
  private static instance: MCPManager | null;
  private readonly catalogRecoveryTracker: MCPServerCatalogRecoveryTracker;
  /** Connections whose server did not open a second one for calls that may ask. */
  private readonly unanswered = new WeakSet<MCPConnection>();
  /** Asked once for everybody this manager serves: it describes a server, not a person. */
  private readonly listingRefusals = new ListingRefusals();
  private readonly recoveryCancellation = new WeakMap<
    Promise<void>,
    { controller: AbortController; waiters: number; connection: MCPConnection }
  >();

  /** Each OAuth recovery's prompt relay, for waiters that hold only the recovery promise. */
  private readonly recoveryPrompts = new WeakMap<Promise<void>, OAuthLifecycleRelay>();
  /** How to end a guarded caller's wait, by the signal its guard issued. */
  private readonly unattendedCallers = new WeakMap<AbortSignal, () => void>();

  private readonly oauthRecoveries = new WeakMap<
    MCPConnection,
    {
      promise: Promise<void>;
      callbacks?: OAuthLifecycleRelay;
      allowsTakeover: boolean;
      takeoverClaimed?: boolean;
      directBearerRecoveryConsumed?: boolean;
      directBearerRecoveryState?: t.DirectBearerRecoveryState;
    }
  >();

  constructor(
    catalogRecoveryMaxStateEntries?: number,
    catalogRecoveryMaxDetachedDiscoveries?: number,
    private readonly appBindingCodec: MCPAppBindingCodec | undefined = undefined,
  ) {
    super();
    this.catalogRecoveryTracker = new MCPServerCatalogRecoveryTracker(
      catalogRecoveryMaxStateEntries,
      catalogRecoveryMaxDetachedDiscoveries,
    );
  }

  /** Per-process admission for follow-up requests and optional first document reads. */
  public readonly appOperationBudget: MCPAppOperationBudget = new MCPAppOperationBudget();

  private readonly resourceUriCache = new Map<string, Map<string, { uri: string }>>();

  private readonly appHiddenToolCache = new Map<string, Set<string>>();
  /** Tools a server offers only to its Apps. The agent builder never lists them. */
  private readonly appOnlyToolCache = new Map<string, Set<string>>();
  private readonly knownToolNamesCache = new Map<string, Set<string>>();
  /** What the server says about each tool, and whether it says nothing about any. */
  private readonly toolHintsCache = new Map<string, ToolHintsEntry>();
  private readonly toolInputSchemaCache = new Map<string, Map<string, Record<string, unknown>>>();
  /**
   * Stamp of the connection each cache entry was built from, to detect reconnects (createdAt) and
   * live tools/list_changed notifications (toolListVersion) that createdAt alone would miss.
   */
  private readonly toolCacheConnStamp = new Map<string, string>();

  /** Creates and initializes the singleton MCPManager instance */
  public static async createInstance(
    configs: t.MCPServers,
    options?: {
      catalogRecoveryMaxStateEntries?: number;
      catalogRecoveryMaxDetachedDiscoveries?: number;
      appBindingCodec?: MCPAppBindingCodec;
    },
  ): Promise<MCPManager> {
    if (MCPManager.instance) throw new Error('MCPManager has already been initialized.');
    MCPManager.instance = new MCPManager(
      options?.catalogRecoveryMaxStateEntries,
      options?.catalogRecoveryMaxDetachedDiscoveries,
      options?.appBindingCodec,
    );
    await MCPManager.instance.initialize(configs);
    return MCPManager.instance;
  }

  /** Returns the singleton MCPManager instance */
  public static getInstance(): MCPManager {
    if (!MCPManager.instance) throw new Error('MCPManager has not been initialized.');
    return MCPManager.instance;
  }

  /** Initializes the MCPManager by setting up server registry and app connections */
  public async initialize(configs: t.MCPServers): Promise<void> {
    await MCPServersInitializer.initialize(configs);
    this.appConnections = new ConnectionsRepository(undefined);
  }

  public getCatalogRecoveryTracker(): MCPServerCatalogRecoveryTracker {
    return this.catalogRecoveryTracker;
  }

  /** Returns shared operator sessions only for the standard handshake they negotiated. */
  public async getLoadedAppConnections(
    capabilityProfile: MCPClientCapabilityProfile = STANDARD_MCP_CAPABILITY_PROFILE,
  ): Promise<Map<string, MCPConnection>> {
    if (capabilityProfile !== STANDARD_MCP_CAPABILITY_PROFILE) {
      return new Map();
    }
    return (await this.appConnections?.getLoaded()) ?? new Map();
  }

  public clearCatalogRecoveryState(
    userId: string,
    serverName?: string,
    generation?: string,
    capabilityProfile?: MCPClientCapabilityProfile,
  ): void {
    this.catalogRecoveryTracker.clear(userId, serverName, generation, capabilityProfile);
  }

  public override async disconnectUserConnection(
    userId: string,
    serverName: string,
    options?: Parameters<UserConnectionManager['disconnectUserConnection']>[2],
  ): Promise<void> {
    if ((options?.reason ?? 'mutation') === 'mutation') {
      this.clearCatalogRecoveryState(userId, serverName, undefined, options?.capabilityProfile);
      if (isWholeTeardown(options)) endKeptCalls(userId, serverName);
    }
    await super.disconnectUserConnection(userId, serverName, options);
  }

  public override async disconnectUserConnections(
    userId: string,
    options?: Parameters<UserConnectionManager['disconnectUserConnections']>[1],
  ): Promise<void> {
    if ((options?.reason ?? 'mutation') === 'mutation' && isWholeTeardown(options)) {
      endKeptCalls(userId);
    }
    await super.disconnectUserConnections(userId, options);
  }

  /**
   * Notes the server's settings and the person's sign-in now, and gives back a check whether they
   * are still the same and the person may still use the server and the agent.
   */
  private watchAccess({
    user,
    config,
    serverName,
    flowManager,
    isAllowed,
  }: {
    user: IUser;
    config: t.ParsedServerConfig;
    serverName: string;
    flowManager: Pick<FlowStateManager, 'getLeaseGeneration'>;
    isAllowed?: () => Promise<boolean>;
  }): () => Promise<boolean> {
    const userId = user.id;
    const leaseId = getMCPOAuthLeaseId(userId, serverName, user.tenantId);
    const read = async () => {
      const [current, signIn, values] = await Promise.all([
        this.getPrincipalServerConfig(serverName, user),
        /** Moves on when the person signs out, not when a token is renewed. */
        flowManager.getLeaseGeneration(leaseId),
        hasCustomUserVars(config) && getMCPToolsChangedGeneration({ userId, serverName }),
      ]);
      return { signIn, values, server: current && getMCPAppToolsPublicationGeneration(current) };
    };
    const start = read();
    /** Reported by the check. Most calls ask nothing and never need it. */
    start.catch(() => undefined);
    return async () => {
      const [before, now, mayUse] = await Promise.all([start, read(), isAllowed?.() ?? true]);
      return mayUse && isDeepStrictEqual(now, before);
    };
  }

  /** Guards a caller nobody can sign in for; see {@link guardUnattendedOAuth}. */
  private guardUnattended(
    callerSignal: AbortSignal | undefined,
    logPrefix: string,
    /** Also told, once, that the server asked for a sign-in nobody can give. */
    onSignInRequired?: () => void,
  ): { signal: AbortSignal; oauthStart: t.OAuthStartHandler; oauthEnd: undefined } {
    const { signal, oauthStart, leave } = guardUnattendedOAuth(callerSignal, () => {
      logger.warn(`${logPrefix} Sign-in required on an unattended run; not prompting`);
      onSignInRequired?.();
    });
    this.unattendedCallers.set(signal, leave);
    return { signal, oauthStart, oauthEnd: undefined };
  }

  public override getUserConnection(opts: t.UserMCPConnectionOptions): Promise<MCPConnection> {
    if (opts.unattended) {
      opts = {
        ...opts,
        ...this.guardUnattended(opts.signal, `[MCP][User: ${opts.user?.id}][${opts.serverName}]`),
        unattended: false,
      };
    }
    const connectionTarget = this.getSuppliedConnectionTarget(opts);
    if (connectionTarget) {
      return this.getVisibleUserConnection(opts, connectionTarget);
    }
    return this.resolveConnectionTarget(opts).then((resolvedTarget) => {
      opts.signal?.throwIfAborted();
      if (!resolvedTarget) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          `[MCP] Configuration for server "${opts.serverName}" not found.`,
        );
      }
      return this.getManagedUserConnection(opts, resolvedTarget);
    });
  }

  /**
   * Hiding is an access boundary, so a target the caller resolved earlier is checked again here,
   * where every supplied user connection passes; a registry-resolved target was already filtered.
   * The check is fenced from the call on, as the creation it precedes would be, so a teardown
   * that lands while it runs still reaches this connection.
   */
  private async getVisibleUserConnection(
    opts: t.UserMCPConnectionOptions,
    connectionTarget: t.MCPConnectionTarget,
  ): Promise<MCPConnection> {
    const userId = opts.user?.id;
    const fence = userId
      ? this.createConnectionMutationFence(
          userId,
          opts.serverName,
          opts.capabilityProfile ?? STANDARD_MCP_CAPABILITY_PROFILE,
        )
      : undefined;
    let connection: Promise<MCPConnection>;
    try {
      const hidden = await MCPServersRegistry.getInstance().isHiddenFromPrincipal(
        opts.serverName,
        connectionTarget.serverConfig,
        opts.user,
      );
      fence?.assertCurrent();
      if (hidden) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          `[MCP] Configuration for server "${opts.serverName}" not found.`,
        );
      }
      connection = this.getManagedUserConnection(opts, connectionTarget);
    } finally {
      fence?.release();
    }
    return connection;
  }

  private async getManagedUserConnection(
    opts: t.UserMCPConnectionOptions,
    connectionTarget: t.MCPConnectionTarget,
  ): Promise<MCPConnection> {
    const resolvedOpts = {
      ...opts,
      serverConfig: undefined,
      connectionTarget,
    } as t.UserMCPConnectionOptions;
    const userId = opts.user?.id;
    if (
      opts.forceNew ||
      opts.ephemeralConnection ||
      !userId ||
      requiresScheduledMCPBearerConnection(
        opts.requestScopedConnections,
        connectionTarget.serverConfig,
      )
    ) {
      return super.getUserConnection(resolvedOpts);
    }

    const capabilityProfile = opts.capabilityProfile ?? STANDARD_MCP_CAPABILITY_PROFILE;
    const connectionKey = getMCPAgentConnectionKey(
      getMCPUserConnectionPoolKey(userId, opts.serverName, capabilityProfile),
      connectionTarget.serverConfig,
      opts.requestBody,
    );
    const requestConnection = opts.requestScopedConnections?.connections.get(connectionKey) as
      | MCPConnection
      | undefined;
    const connection =
      requestConnection ??
      this.userConnections
        .get(userId)
        ?.get(getMCPConnectionPoolKey(opts.serverName, capabilityProfile));
    const recovery = connection ? this.oauthRecoveries.get(connection) : undefined;
    const requestedConfigGeneration = getMCPAppToolsPublicationGeneration(
      connectionTarget.serverConfig,
    );
    const connectionMatchesTarget =
      connection == null ||
      (this.getToolConfigGeneration(connection) === requestedConfigGeneration &&
        !this.hasOtherSavedValues(connection, opts.customUserVars));
    if (recovery && connectionMatchesTarget) {
      if (recovery.directBearerRecoveryConsumed && opts.directBearerRecoveryState) {
        opts.directBearerRecoveryState.attempted = true;
        opts.directBearerRecoveryState.resolvedConfig =
          recovery.directBearerRecoveryState?.resolvedConfig;
      }
      if (recovery.callbacks) {
        await recovery.callbacks.add({
          oauthStart: opts.oauthStart,
          oauthEnd: opts.oauthEnd,
          flowManager: opts.flowManager,
          userId,
          serverName: opts.serverName,
        });
      }
      await this.waitForActiveRecovery(recovery.promise, opts.signal);
      if (opts.directBearerRecoveryState && recovery.directBearerRecoveryState) {
        Object.assign(opts.directBearerRecoveryState, recovery.directBearerRecoveryState);
      }
    }

    return super.getUserConnection(resolvedOpts);
  }

  /** Runs work against a user connection while preventing recovery from replacing its SDK client. */
  public async withUserConnectionLease<TResult>(
    opts: t.UserMCPConnectionOptions,
    operation: (connection: MCPConnection) => Promise<TResult>,
  ): Promise<TResult> {
    while (true) {
      const connection = await this.getUserConnection(opts);
      this.retainConnection(connection);
      const recovery = this.oauthRecoveries.get(connection)?.promise;
      if (recovery) {
        await this.releaseConnection(connection);
        await this.waitForActiveRecovery(recovery, opts.signal);
        continue;
      }

      try {
        return await operation(connection);
      } finally {
        await this.releaseConnection(connection);
      }
    }
  }

  private waitForActiveRecovery(recovery: Promise<void>, signal?: AbortSignal): Promise<void> {
    /** Every recovery wait passes here, including ones that registered no prompt handler. */
    const leave = signal && this.unattendedCallers.get(signal);
    if (leave) {
      const stopWatching = this.recoveryPrompts.get(recovery)?.onSignInRequested(leave);
      if (stopWatching) void recovery.then(stopWatching, stopWatching);
    }
    const shared = this.recoveryCancellation.get(recovery);
    if (shared) {
      shared.waiters++;
    }
    let released = false;
    const release = (aborted: boolean) => {
      if (released || !shared) {
        return;
      }
      released = true;
      shared.waiters--;
      if (aborted && shared.waiters === 0) {
        const abortIfUnowned = () => {
          if (shared.waiters === 0 && !this.hasConnectionBorrowers(shared.connection)) {
            shared.controller.abort(signal?.reason);
          }
        };
        if (this.hasConnectionBorrowers(shared.connection)) {
          /** A leased call registers recovery before releasing its lease after a rejection. */
          void this.waitForConnectionBorrowersToDrain(shared.connection).then(abortIfUnowned);
        } else {
          abortIfUnowned();
        }
      }
    };
    if (!signal) {
      return recovery.finally(() => release(false));
    }

    return new Promise<void>((resolve, reject) => {
      const onRecoveryResolved = () => {
        release(false);
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onRecoveryRejected = (error: unknown) => {
        release(false);
        signal.removeEventListener('abort', onAbort);
        reject(error);
      };
      const onAbort = () => {
        release(true);
        signal.removeEventListener('abort', onAbort);
        const reason = signal.reason;
        reject(reason instanceof Error ? reason : new Error('OAuth recovery wait aborted'));
      };

      recovery.then(onRecoveryResolved, onRecoveryRejected);
      if (signal.aborted) {
        onAbort();
        return;
      }

      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  protected override getActiveConnectionRecovery(
    connection: MCPConnection,
  ): Promise<void> | undefined {
    return this.oauthRecoveries.get(connection)?.promise;
  }

  protected override propagateDirectBearerRecoveryState(
    connection: MCPConnection,
    state?: t.DirectBearerRecoveryState,
  ): void {
    const recovery = this.oauthRecoveries.get(connection);
    if (state && recovery?.directBearerRecoveryConsumed) {
      state.attempted = true;
      const sharedState = recovery.directBearerRecoveryState;
      if (sharedState) {
        state.resolvedConfig = sharedState.resolvedConfig;
        void recovery.promise.then(
          () => {
            state.resolvedConfig = sharedState.resolvedConfig;
          },
          () => undefined,
        );
      }
    }
  }

  protected override waitForConnectionRecovery(
    recovery: Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.waitForActiveRecovery(recovery, signal);
  }

  private claimRecoveryTakeover(recovery: {
    allowsTakeover: boolean;
    takeoverClaimed?: boolean;
  }): boolean {
    if (!recovery.allowsTakeover || recovery.takeoverClaimed) {
      return false;
    }
    recovery.takeoverClaimed = true;
    return true;
  }

  private async resolveCheckoutTarget(args: {
    serverName: string;
    user?: IUser;
    connectionTarget?: t.MCPConnectionTarget;
    serverConfig?: t.ParsedServerConfig;
  }): Promise<t.MCPConnectionTarget | undefined> {
    const registry = MCPServersRegistry.getInstance();
    const suppliedConfig = args.connectionTarget?.serverConfig ?? args.serverConfig;
    /** A config resolved before a hide took effect must not outlive it: hiding is an access boundary. */
    if (
      suppliedConfig &&
      (await registry.isHiddenFromPrincipal(args.serverName, suppliedConfig, args.user))
    ) {
      return undefined;
    }
    if (args.connectionTarget) {
      return args.connectionTarget;
    }
    const resolvedConfig =
      suppliedConfig ?? (await this.getPrincipalServerConfig(args.serverName, args.user));
    if (!resolvedConfig) {
      return undefined;
    }
    return {
      serverConfig: resolvedConfig,
      connectionOwner: (await registry.isAppServerConfig(args.serverName, resolvedConfig))
        ? 'operator'
        : 'principal',
    };
  }

  /** Retrieves an app-level or user-specific connection based on provided arguments. */
  public async getConnection(
    args: {
      serverName: string;
      user?: IUser;
      forceNew?: boolean;
      ephemeralConnection?: boolean;
      flowManager?: FlowStateManager<MCPOAuthTokens | null>;
      /** Pre-resolved connection target for callers that already completed policy selection. */
      connectionTarget?: t.MCPConnectionTarget;
      /** Pre-resolved config retained for ordinary callers. */
      serverConfig?: t.ParsedServerConfig;
      /** One-shot direct-bearer recovery budget shared with the invoking tool call. */
      directBearerRecoveryState?: t.DirectBearerRecoveryState;
    } & Omit<t.OAuthConnectionOptions, 'useOAuth' | 'user' | 'flowManager'>,
  ): Promise<MCPConnection> {
    const userId = args.user?.id;
    const capabilityProfile = args.capabilityProfile ?? STANDARD_MCP_CAPABILITY_PROFILE;
    const connectionTarget = await this.resolveCheckoutTarget(args);
    if (
      connectionTarget &&
      userId &&
      (connectionTarget.connectionOwner === 'principal' ||
        requiresUserScopedConnection(connectionTarget.serverConfig) ||
        hasApps(capabilityProfile) ||
        canAnswer(capabilityProfile))
    ) {
      return this.getUserConnection({
        ...args,
        capabilityProfile,
        serverConfig: undefined,
        connectionTarget,
      } as Parameters<typeof this.getUserConnection>[0]);
    }

    if (
      connectionTarget?.connectionOwner === 'operator' &&
      capabilityProfile === STANDARD_MCP_CAPABILITY_PROFILE &&
      canUseAppConnection(connectionTarget.serverConfig)
    ) {
      const appConnection = await this.appConnections!.get(args.serverName, {
        expectedConfig: connectionTarget.serverConfig,
      });
      if (appConnection) {
        return appConnection;
      }
    } else if (connectionTarget && userId) {
      return this.getUserConnection({
        ...args,
        serverConfig: undefined,
        connectionTarget,
      } as Parameters<MCPManager['getUserConnection']>[0]);
    }
    throw new McpError(
      ErrorCode.InvalidRequest,
      `No connection found for server ${args.serverName}`,
    );
  }

  /** Checks out a connection together with the exact target used to create or reuse it. */
  private async checkoutConnection(
    args: Parameters<MCPManager['getConnection']>[0] & { toolName?: string },
  ): Promise<{ connection: MCPConnection; connectionTarget: t.MCPConnectionTarget }> {
    const { toolName, ...connectionArgs } = args;
    const connectionTarget = await this.resolveCheckoutTarget(connectionArgs);
    if (!connectionTarget) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `No connection found for server ${connectionArgs.serverName}`,
      );
    }
    if (toolName != null && !isToolAllowed(toolName, connectionTarget.serverConfig.toolFilter)) {
      const logPrefix = connectionArgs.user?.id
        ? `[MCP][User: ${connectionArgs.user.id}][${connectionArgs.serverName}]`
        : `[MCP][${connectionArgs.serverName}]`;
      throw new McpError(
        ErrorCode.InvalidRequest,
        `${logPrefix} Tool "${toolName}" is not allowed on server "${connectionArgs.serverName}".`,
      );
    }
    const connection = await this.getConnection({
      ...connectionArgs,
      serverConfig: undefined,
      connectionTarget,
    });
    return { connection, connectionTarget };
  }

  /**
   * Discovers tools from an MCP server, even when OAuth is required.
   * Per MCP spec, tool listing should be possible without authentication.
   * Use this for agent initialization to get tool schemas before OAuth flow.
   */
  public async discoverServerTools(args: t.ToolDiscoveryOptions): Promise<t.ToolDiscoveryResult> {
    const { serverName, user } = args;
    const capabilityProfile = args.capabilityProfile ?? STANDARD_MCP_CAPABILITY_PROFILE;
    const registry = MCPServersRegistry.getInstance();
    const serverConfig =
      args.serverConfig ??
      (await this.getPrincipalServerConfig(serverName, user, args.configServers));

    if (
      !serverConfig ||
      (args.serverConfig && (await registry.isHiddenFromPrincipal(serverName, serverConfig, user)))
    ) {
      logger.warn('[MCP][Discovery] Server configuration not found');
      return { tools: null, oauthRequired: false, oauthUrl: null };
    }

    try {
      const useAppConnection =
        capabilityProfile === STANDARD_MCP_CAPABILITY_PROFILE &&
        !serverConfig.agentKey &&
        canUseAppConnection(serverConfig) &&
        (await registry.isAppServerConfig(serverName, serverConfig));
      const existingAppConnection = useAppConnection
        ? await this.appConnections?.get(serverName)
        : null;
      /** Cancels the shared connection's health probe and `tools/list` for THIS caller only —
       *  an aborted probe reports false without touching the shared connection's state. Combines
       *  the budget with the caller's own signal so cancelling the request also stops the work. */
      const budgetSignal =
        existingAppConnection != null
          ? createDeadlineAbortSignal(args.deadlineMs, args.signal)
          : undefined;
      if (existingAppConnection && (await existingAppConnection.isConnected(budgetSignal))) {
        const snapshot = await existingAppConnection.fetchOrderedToolsSnapshot(
          args.deadlineMs,
          budgetSignal,
        );
        return {
          tools: snapshot.complete ? snapshot.tools : null,
          oauthRequired: false,
          oauthUrl: null,
        };
      }
    } catch {
      logger.debug('[MCP][Discovery] App connection unavailable; trying discovery mode');
    }

    /** A probe aborted by the caller is not a dead server: falling through here would open a
     *  fresh connection on behalf of a request that no longer exists (or a budget already
     *  spent), and the fallback keeps running after the caller has gone. */
    if (
      args.signal?.aborted === true ||
      (args.deadlineMs != null && Date.now() >= args.deadlineMs)
    ) {
      logger.debug(
        '[MCP][Discovery] Caller cancelled or budget spent; skipping discovery fallback',
      );
      return { tools: null, oauthRequired: false, oauthUrl: null };
    }

    /** Discovery sends no `requestHeaders`, so only the body values the catalog
     *  connection itself needs can block it. A server whose body placeholders
     *  live solely in `requestHeaders` still lists its tools. */
    const catalogConfig = toCatalogConnectionConfig(serverConfig);
    const missingBodyFields = getMissingRuntimeBodyPlaceholderFields(
      catalogConfig,
      args.requestBody,
    );
    if (missingBodyFields.length > 0) {
      logger.warn('[MCP][Discovery] Runtime request fields are missing', {
        missingBodyFieldCount: missingBodyFields.length,
      });
      return { tools: null, oauthRequired: false, oauthUrl: null };
    }

    const { allowedDomains, allowedAddresses, useSSRFProtection, mcpApps } =
      await registry.resolveAllowlists({ userId: user?.id, role: user?.role });
    await this.assertResolvedRuntimeConfigAllowed({
      config: catalogConfig,
      user,
      customUserVars: args.customUserVars,
      requestBody: args.requestBody,
      graph: { ...args, serverName },
      allowedDomains,
      allowedAddresses,
      logPrefix: '[MCP][Discovery]',
    });

    const useOAuth = requiresOAuthMachinery(serverConfig);
    const dbSourced = isUserSourced(serverConfig);
    const basic: t.BasicConnectionOptions = {
      dbSourced,
      serverName,
      serverConfig: catalogConfig,
      serverDefinition: serverConfig,
      useSSRFProtection,
      allowedDomains,
      allowedAddresses,
      ...(user && { cycles: this.cycles.for(user.id, serverName) }),
      listingRefusals: this.listingRefusals,
      ...(registry.programs && { programs: registry.programs }),
      capabilityProfile,
      ...(capabilityProfile === MCP_APPS_CAPABILITY_PROFILE && {
        operationLimits: mcpApps.operationLimits,
      }),
    };

    const finalizeDiscoveryResult = async (
      result: Awaited<ReturnType<typeof MCPConnectionFactory.discoverTools>>,
    ): Promise<t.ToolDiscoveryResult> => {
      if (result.connection) {
        try {
          await result.connection.dispose();
        } catch {
          logger.warn('[MCP][Discovery] Failed to dispose discovery connection');
        }
      }
      return {
        tools: result.tools,
        oauthRequired: result.oauthRequired,
        oauthUrl: result.oauthUrl,
        ...(result.oauthRequired && {
          authenticationKind: getDiscoveryAuthenticationKind(serverConfig, true),
        }),
      };
    };

    if (!useOAuth) {
      const result = await MCPConnectionFactory.discoverTools(basic, {
        user: args.user,
        customUserVars: args.customUserVars,
        requestBody: args.requestBody,
        graphTokenResolver: args.graphTokenResolver,
        upstreamTokenProvider: args.upstreamTokenProvider,
        upstreamTokenProviderResolver: args.upstreamTokenProviderResolver,
        connectionTimeout: args.connectionTimeout,
        deadlineMs: args.deadlineMs,
        signal: args.signal,
      });
      return finalizeDiscoveryResult(result);
    }

    if (!user || !args.flowManager) {
      logger.warn('[MCP][Discovery] OAuth server requires a user and flow manager');
      return {
        tools: null,
        oauthRequired: true,
        oauthUrl: null,
        authenticationKind: getDiscoveryAuthenticationKind(serverConfig),
      };
    }

    const result = await MCPConnectionFactory.discoverTools(basic, {
      user,
      useOAuth: true,
      flowManager: args.flowManager,
      tokenMethods: args.tokenMethods,
      signal: args.signal,
      oauthStart: args.oauthStart,
      customUserVars: args.customUserVars,
      requestBody: args.requestBody,
      graphTokenResolver: args.graphTokenResolver,
      connectionTimeout: args.connectionTimeout,
      deadlineMs: args.deadlineMs,
      refusalMaxAgeMs: args.refusalMaxAgeMs,
      onOAuthCredentialsChanged: args.onOAuthCredentialsChanged,
      onOAuthCredentialsAdopted: args.onOAuthCredentialsAdopted,
      onOAuthCredentialsChanging: args.onOAuthCredentialsChanging,
      onOAuthCredentialsInvalidated: () =>
        getMCPToolsChangedGeneration({ userId: user.id, serverName }),
      onDiscoveryDetached: args.onDiscoveryDetached,
      oboTokenResolver: args.oboTokenResolver,
      oboTrustChecker: args.oboTrustChecker,
      upstreamTokenProvider: args.upstreamTokenProvider,
      upstreamTokenProviderResolver: args.upstreamTokenProviderResolver,
      oboIdentityContext: args.oboIdentityContext,
    });

    return finalizeDiscoveryResult(result);
  }

  /** Returns all available tool functions from app-level connections */
  public async getAppToolFunctions(): Promise<t.LCAvailableTools> {
    const toolFunctions: t.LCAvailableTools = {};
    const configs = await MCPServersRegistry.getInstance().getAllServerConfigs();
    for (const config of Object.values(configs)) {
      if (canUseAppConnection(config) && config.toolFunctions != null) {
        Object.assign(toolFunctions, config.toolFunctions);
      }
    }
    return toolFunctions;
  }

  /** Opens eligible app-shared sessions after the inspected startup catalog has been cached. */
  public async connectAppServers(): Promise<void> {
    try {
      const configs = await MCPServersRegistry.getInstance().getAllServerConfigs();
      const serverNames = Object.entries(configs)
        .filter(([, config]) => canUseAppConnection(config))
        .map(([serverName]) => serverName);
      const connections = await this.appConnections?.getMany(serverNames, {
        continueOnError: true,
        refreshTools: false,
      });
      if (!connections) {
        return;
      }
      await Promise.all(
        Array.from(connections.values(), (connection) => connection.refreshToolList()),
      );
    } catch (error) {
      logger.warn('[MCP] Failed to establish one or more app connections after inspection', error);
    }
  }

  /** Closes app-shared MCP sessions during graceful process shutdown. */
  public async disconnectAppServers(): Promise<void> {
    await Promise.all(this.appConnections?.disconnectAll() ?? []);
  }

  /** Returns tool functions with the generation bound to their originating user connection. */
  public async getServerToolFunctionsSnapshot(
    userId: string,
    serverName: string,
    serverConfig?: t.ParsedServerConfig,
    options?: {
      deadlineMs?: number;
      signal?: AbortSignal;
      capabilityProfile?: MCPClientCapabilityProfile;
    },
  ): Promise<{
    tools: t.LCAvailableTools | null;
    publicationGeneration?: string;
    publicationRevision?: string;
  }> {
    try {
      const signal = createDeadlineAbortSignal(options?.deadlineMs, options?.signal);
      const capabilityProfile = options?.capabilityProfile ?? STANDARD_MCP_CAPABILITY_PROFILE;
      const readToolCatalog = (connection: MCPConnection) =>
        options == null
          ? MCPServerInspector.getToolCatalog(serverName, connection)
          : MCPServerInspector.getToolCatalog(serverName, connection, options.deadlineMs, signal);
      const registry = MCPServersRegistry.getInstance();
      const effectiveConfig = serverConfig ?? (await registry.getServerConfig(serverName, userId));
      if (effectiveConfig?.agentKey) {
        return { tools: null };
      }
      const useAppConnection =
        capabilityProfile === STANDARD_MCP_CAPABILITY_PROFILE &&
        effectiveConfig != null &&
        canUseAppConnection(effectiveConfig) &&
        (await registry.isAppServerConfig(serverName, effectiveConfig));
      const existingAppConnection = useAppConnection
        ? await this.appConnections?.get(serverName)
        : null;
      if (existingAppConnection != null) {
        return readToolCatalog(existingAppConnection);
      }

      let awaitedRecovery: Promise<void> | undefined;
      let awaitedRefresh: Promise<void> | undefined;
      while (true) {
        const userConnections = this.userConnections.get(userId);
        const connection = userConnections?.get(
          getMCPConnectionPoolKey(serverName, capabilityProfile),
        );
        if (!connection) {
          /** A reconnect between dropping its connection and storing the new one: read the
           *  catalog it republishes rather than send the caller on to open another. */
          const refresh = this.getCatalogRefresh(userId, serverName);
          if (refresh == null || refresh === awaitedRefresh) {
            return { tools: null };
          }
          awaitedRefresh = refresh;
          const wait = await waitUntilDeadline(refresh, undefined, signal);
          if (!wait.settled) {
            return { tools: null };
          }
          continue;
        }

        if (effectiveConfig == null) {
          await this.disconnectUserConnection(userId, serverName, { capabilityProfile });
          return { tools: null };
        }
        const connectionConfigGeneration = this.getToolConfigGeneration(connection);
        const effectiveConfigGeneration = getMCPAppToolsPublicationGeneration(effectiveConfig);
        if (
          connectionConfigGeneration != null &&
          effectiveConfigGeneration != null &&
          connectionConfigGeneration !== effectiveConfigGeneration
        ) {
          await this.disconnectUserConnection(userId, serverName, { capabilityProfile });
          return { tools: null };
        }
        const publicationGeneration = this.getToolPublicationGeneration(connection);
        const currentGeneration = await getMCPToolsChangedGeneration({ userId, serverName });
        if (
          publicationGeneration != null &&
          currentGeneration != null &&
          publicationGeneration !== currentGeneration
        ) {
          await this.disconnectUserConnection(userId, serverName, { capabilityProfile });
          return { tools: null };
        }

        this.retainConnection(connection);
        const recovery = this.oauthRecoveries.get(connection)?.promise;
        if (recovery && recovery !== awaitedRecovery) {
          awaitedRecovery = recovery;
          await this.releaseConnection(connection);
          await this.waitForConnectionRecovery(recovery, signal);
          continue;
        }

        try {
          const { tools } = await readToolCatalog(connection);
          const generationAfterFetch = await getMCPToolsChangedGeneration({ userId, serverName });
          if (
            publicationGeneration != null &&
            generationAfterFetch != null &&
            publicationGeneration !== generationAfterFetch
          ) {
            await this.disconnectUserConnection(userId, serverName, { capabilityProfile });
            return { tools: null };
          }
          return { tools, publicationGeneration };
        } finally {
          await this.releaseConnection(connection);
        }
      }
    } catch (error) {
      logger.warn(
        `[getServerToolFunctions] Error getting tool functions for server ${serverName}`,
        error,
      );
      return { tools: null };
    }
  }

  /** Returns all available tool functions from all connections available to user. */
  public async getServerToolFunctions(
    userId: string,
    serverName: string,
  ): Promise<t.LCAvailableTools | null> {
    return (await this.getServerToolFunctionsSnapshot(userId, serverName)).tools;
  }

  /**
   * Resolves live `initialize` instructions for a user- or request-scoped server
   * whose `serverInstructions` flag is enabled without populating the shared registry.
   * Request-scoped and scheduled-bearer configs read only from `requestScopedConnections`
   * under the active agent key and never fall back to durable user connections.
   */
  private async resolveLiveConnectionInstructions(
    serverName: string,
    config: t.ParsedServerConfig,
    userId: string,
    options?: t.MCPInstructionsOptions,
  ): Promise<string | undefined> {
    if (config.inspectionFailed) {
      return undefined;
    }

    const requestScopedConnections =
      options?.requestScopedConnections &&
      !options.requestScopedConnections.cleanupStarted &&
      !options.requestScopedConnections.quiesceStarted
        ? options.requestScopedConnections
        : undefined;
    const profiles: readonly MCPClientCapabilityProfile[] = options?.capabilityProfile
      ? [options.capabilityProfile]
      : [STANDARD_MCP_CAPABILITY_PROFILE, MCP_APPS_CAPABILITY_PROFILE];
    const agentBody = withMCPAgentContext(undefined, options?.agentId);
    // The registry has the shared definition. Check every eligible profile for this agent first.
    const pool = requestScopedConnections?.connections;
    if (pool?.size && !config.agentKey && config.customUserVars && options?.agentId) {
      const agentKey = { agentId: stripAgentIdSuffix(options.agentId), allowed: true };
      const keyed = { ...config, agentKey };
      if (
        profiles.some((profile) => {
          const base = getMCPUserConnectionPoolKey(userId, serverName, profile);
          return pool.has(getMCPAgentConnectionKey(base, keyed, agentBody));
        })
      ) {
        config = keyed;
      }
    }
    const isRequestScoped =
      requiresScheduledMCPBearerConnection(options?.requestScopedConnections, config) ||
      requiresEphemeralUserConnection(config);
    const userConnections = isRequestScoped ? undefined : this.userConnections.get(userId);
    let effectiveConfigGeneration: string | null | undefined;
    let publicationGenerationCheck:
      | { status: 'ok'; generation: string | undefined }
      | { status: 'failed' }
      | undefined;

    for (const profile of profiles) {
      const candidates: Array<{ connection: MCPConnection; durable: boolean }> = [];
      if (requestScopedConnections) {
        const requestKey = getMCPAgentConnectionKey(
          getMCPUserConnectionPoolKey(userId, serverName, profile),
          config,
          agentBody,
        );
        const requestConnection = requestScopedConnections.connections.get(requestKey) as
          | MCPConnection
          | undefined;
        if (requestConnection) {
          candidates.push({ connection: requestConnection, durable: false });
        }
      }
      if (userConnections) {
        const durableConnection = userConnections.get(getMCPConnectionPoolKey(serverName, profile));
        if (durableConnection) {
          candidates.push({ connection: durableConnection, durable: true });
        }
      }

      for (const { connection, durable } of candidates) {
        if (config.updatedAt && connection.isStale?.(config.updatedAt)) {
          continue;
        }
        const state = connection.getConnectionState?.();
        if (state != null && state !== 'connected') {
          continue;
        }
        if (durable && this.hasLostToolPublicationLease(connection)) {
          continue;
        }
        const connectionConfigGeneration = this.getToolConfigGeneration(connection);
        if (connectionConfigGeneration != null) {
          if (effectiveConfigGeneration === undefined) {
            try {
              effectiveConfigGeneration = getMCPAppToolsPublicationGeneration(config);
            } catch {
              effectiveConfigGeneration = null;
            }
          }
          if (
            effectiveConfigGeneration == null ||
            connectionConfigGeneration !== effectiveConfigGeneration
          ) {
            continue;
          }
        }
        if (durable) {
          const publicationGeneration = this.getToolPublicationGeneration(connection);
          if (publicationGeneration != null) {
            if (publicationGenerationCheck === undefined) {
              try {
                publicationGenerationCheck = {
                  status: 'ok',
                  generation: await getMCPToolsChangedGeneration({ userId, serverName }),
                };
              } catch {
                publicationGenerationCheck = { status: 'failed' };
              }
            }
            if (
              publicationGenerationCheck.status === 'failed' ||
              (publicationGenerationCheck.generation != null &&
                publicationGeneration !== publicationGenerationCheck.generation)
            ) {
              continue;
            }
          }
        }
        const liveInstructions = connection.getInstructions();
        if (liveInstructions) {
          return liveInstructions;
        }
      }
    }

    return undefined;
  }

  /**
   * Get instructions for MCP servers
   * @param serverNames Optional array of server names. If not provided or empty, returns all servers.
   * @param user The acting user: a librechat.yaml server hidden from them contributes nothing,
   *   whichever caller named it (a model spec can pin one).
   * @returns Object mapping server names to their instructions
   */
  public async getInstructions(
    serverNames?: string[],
    configServers?: Record<string, t.ParsedServerConfig>,
    user?: t.MCPLookupUser,
    options?: t.MCPInstructionsOptions,
  ): Promise<Record<string, string>> {
    const instructions: Record<string, string> = {};
    const registry = MCPServersRegistry.getInstance();
    const [configs, hidden] = await Promise.all([
      registry.getAllServerConfigs(undefined, configServers),
      registry.getUserHiddenServerNames(user),
    ]);
    const requestedServers = serverNames ? new Set(serverNames) : null;
    const entries = Object.entries(configs).filter(
      ([serverName, config]) =>
        (!requestedServers || requestedServers.has(serverName)) &&
        (!hidden.has(serverName) || isUserSourced(config)),
    );
    const resolvedEntries = await Promise.all(
      entries.map(async ([serverName, config]) => {
        const resolved = resolveServerInstructions(config);
        if (resolved != null) {
          return [serverName, resolved] as const;
        }
        if (user?.id && isEnabled(config.serverInstructions)) {
          return [
            serverName,
            await this.resolveLiveConnectionInstructions(serverName, config, user.id, options),
          ] as const;
        }
        return [serverName, undefined] as const;
      }),
    );
    for (const [serverName, resolved] of resolvedEntries) {
      if (resolved != null) {
        instructions[serverName] = resolved;
      }
    }
    if (!serverNames) return instructions;
    return pick(instructions, serverNames);
  }

  /**
   * Format MCP server instructions for injection into context
   * @param serverNames Optional array of server names to include. If not provided, includes all servers.
   * @param user The acting user, whose hidden librechat.yaml servers are left out.
   * @returns Formatted instructions string ready for context injection
   */
  public async formatInstructionsForContext(
    serverNames?: string[],
    configServers?: Record<string, t.ParsedServerConfig>,
    user?: t.MCPLookupUser,
    options?: t.MCPInstructionsOptions,
  ): Promise<string> {
    return formatMCPServerInstructions(
      await this.getInstructions(serverNames, configServers, user, options),
    );
  }

  private async recoverOAuthConnection(
    connection: MCPConnection,
    error: unknown,
    serverName: string,
    userId: string,
    attachSharedOAuthHandler: (relay: OAuthLifecycleRelay) => () => void,
    oauthStart: t.OAuthStartHandler | undefined,
    oauthEnd: (() => Promise<void>) | undefined,
    flowManager: FlowStateManager<MCPOAuthTokens | null>,
    signal?: AbortSignal,
    allowsTakeover = true,
    rejectedCredentialSetId?: string | null,
  ): Promise<void> {
    const existingRecovery = this.oauthRecoveries.get(connection);
    if (existingRecovery) {
      if (existingRecovery.callbacks) {
        await existingRecovery.callbacks.add({
          oauthStart,
          oauthEnd,
          flowManager,
          userId,
          serverName,
        });
      }
      try {
        return await this.waitForActiveRecovery(existingRecovery.promise, signal);
      } catch (recoveryError) {
        if (signal?.aborted) {
          throw recoveryError;
        }
        if (!allowsTakeover || !this.claimRecoveryTakeover(existingRecovery)) {
          throw recoveryError;
        }
        if (this.oauthRecoveries.get(connection) === existingRecovery) {
          this.oauthRecoveries.delete(connection);
        }
        throw new OAuthRecoveryTakeoverRequired();
      }
    }

    const callbacks = new OAuthLifecycleRelay({
      oauthStart,
      oauthEnd,
      logPrefix: `[MCP][User: ${userId}][${serverName}]`,
    });
    const recovery = Promise.resolve().then(async () => {
      const cleanupRequestOAuthHandler = attachSharedOAuthHandler(callbacks);
      try {
        await this.waitForOAuthRecovery(connection, () =>
          connection.emit('oauthReauthenticationRequired', {
            serverName,
            error,
            rejectedCredentialSetId,
            serverUrl: connection.url,
            userId,
          }),
        );
        await this.connectAfterOAuthRecovery(connection, async (connectError) => {
          await this.waitForOAuthRecovery(connection, () =>
            connection.emit('oauthReauthenticationRequired', {
              serverName,
              error: connectError,
              serverUrl: connection.url,
              userId,
              skipSilentRefresh: true,
            }),
          );
        });
      } finally {
        cleanupRequestOAuthHandler();
      }
    });

    const recoveryEntry = { promise: recovery, callbacks, allowsTakeover, takeoverClaimed: false };
    this.recoveryPrompts.set(recovery, callbacks);
    this.oauthRecoveries.set(connection, recoveryEntry);
    this.holdDeferredConnectionDisposal(connection);
    const clearRecovery = () => {
      if (this.oauthRecoveries.get(connection) === recoveryEntry) {
        this.oauthRecoveries.delete(connection);
      }
    };
    const releaseRecoveryDisposal = () => this.releaseDeferredConnectionDisposal(connection);
    void recovery.then(clearRecovery, clearRecovery);
    void recovery.then(releaseRecoveryDisposal, releaseRecoveryDisposal);
    await this.waitForActiveRecovery(recovery, signal);
  }

  private recoverDirectOpenIDBearerConnection({
    connection,
    serverName,
    serverConfig,
    user,
    flowManager,
    tokenMethods,
    oauthStart,
    oauthEnd,
    customUserVars,
    requestBody,
    requestScopedConnections,
    graphTokenResolver,
    upstreamTokenProvider,
    upstreamTokenProviderResolver,
    oboIdentityContext,
    onOAuthCredentialsChanged,
    onOAuthCredentialsChanging,
    signal,
    directBearerRecoveryState = { attempted: true },
  }: {
    connection: MCPConnection;
    serverName: string;
    serverConfig: t.ParsedServerConfig;
    user: IUser;
    flowManager: FlowStateManager<MCPOAuthTokens | null>;
    tokenMethods?: TokenMethods;
    oauthStart?: t.OAuthStartHandler;
    oauthEnd?: () => Promise<void>;
    customUserVars?: Record<string, string>;
    requestBody?: RequestBody;
    requestScopedConnections?: t.RequestScopedMCPConnectionStore;
    graphTokenResolver?: GraphTokenResolver;
    upstreamTokenProvider?: UpstreamTokenProvider;
    upstreamTokenProviderResolver?: UpstreamTokenProviderResolver;
    oboIdentityContext?: AuthIdentityContext;
    onOAuthCredentialsChanged?: t.UserConnectionContext['onOAuthCredentialsChanged'];
    onOAuthCredentialsChanging?: t.UserConnectionContext['onOAuthCredentialsChanging'];
    signal?: AbortSignal;
    directBearerRecoveryState?: t.DirectBearerRecoveryState;
  }): Promise<void> {
    const existing = this.oauthRecoveries.get(connection);
    if (existing) {
      return this.waitForActiveRecovery(existing.promise, signal).then(() => {
        if (existing.directBearerRecoveryState) {
          Object.assign(directBearerRecoveryState, existing.directBearerRecoveryState);
        }
      });
    }

    const capabilityProfile = connection.capabilityProfile;
    const mutationFence = this.createConnectionMutationFence(
      user.id,
      serverName,
      capabilityProfile,
    );
    const recoveryController = new AbortController();
    const recoverySignal = recoveryController.signal;
    const recovery = Promise.resolve().then(async () => {
      let replacementPromise: Promise<MCPConnection>;
      try {
        recoverySignal.throwIfAborted();
        const refreshedConfig = await resolveDirectOpenIDBearerConfig({
          config: applyRequestHeaders(serverConfig),
          upstreamTokenProvider,
          forceRefresh: true,
          signal: recoverySignal,
        });
        directBearerRecoveryState.resolvedConfig = refreshedConfig;
        recoverySignal.throwIfAborted();
        connection.stopReconnecting();
        await this.waitForConnectionBorrowersToDrain(connection);
        recoverySignal.throwIfAborted();
        const requestConnectionKey = getMCPAgentConnectionKey(
          getMCPUserConnectionPoolKey(user.id, serverName, capabilityProfile),
          serverConfig,
          requestBody,
        );
        if (requestScopedConnections?.connections.get(requestConnectionKey) === connection) {
          requestScopedConnections.connections.delete(requestConnectionKey);
          await this.disposeEvictedConnection(
            connection,
            `[MCP][Request-scoped: ${requestConnectionKey}]`,
          );
        }
        mutationFence.assertCurrent();
        recoverySignal.throwIfAborted();
        /** Invocation is synchronous through the replacement's own guard registration, closing
         * the mutation window before this outer reservation is released. */
        replacementPromise = this.getUserConnection({
          serverName,
          serverConfig,
          user,
          forceNew: true,
          flowManager,
          tokenMethods,
          oauthStart,
          oauthEnd,
          customUserVars,
          requestBody,
          requestScopedConnections,
          graphTokenResolver,
          upstreamTokenProvider,
          upstreamTokenProviderResolver,
          oboIdentityContext,
          onOAuthCredentialsChanged,
          onOAuthCredentialsChanging,
          directBearerRecoveryState,
          directBearerResolvedConfig: refreshedConfig,
          signal: recoverySignal,
          capabilityProfile,
        });
      } finally {
        mutationFence.release();
      }
      const replacement = await replacementPromise;
      if (requiresEphemeralUserConnection(serverConfig) && !requestScopedConnections) {
        await this.disposeEvictedConnection(
          replacement,
          `[MCP][User: ${user.id}][${serverName}] Unowned recovery replacement`,
        );
      }
    });
    const recoveryEntry = {
      promise: recovery,
      allowsTakeover: false,
      directBearerRecoveryConsumed: true,
      directBearerRecoveryState,
    };
    this.recoveryCancellation.set(recovery, {
      controller: recoveryController,
      waiters: 0,
      connection,
    });
    this.oauthRecoveries.set(connection, recoveryEntry);
    const clearRecovery = () => {
      if (this.oauthRecoveries.get(connection) === recoveryEntry) {
        this.oauthRecoveries.delete(connection);
      }
    };
    void recovery.then(clearRecovery, clearRecovery);
    return this.waitForActiveRecovery(recovery, signal);
  }

  private async connectAfterOAuthRecovery(
    connection: MCPConnection,
    requestInteractiveRecovery: (error: unknown) => Promise<void>,
  ): Promise<void> {
    await this.waitForConnectionBorrowersToDrain(connection);
    const firstAttempt = await this.connectWithTransientRetries(connection);
    if (firstAttempt.connected) {
      return;
    }
    if (!firstAttempt.oauthHandled) {
      throw firstAttempt.error;
    }
    if (firstAttempt.source === 'silent-refresh') {
      await requestInteractiveRecovery(firstAttempt.error);
    }

    const secondAttempt = await this.connectWithTransientRetries(connection);
    if (!secondAttempt.connected) {
      throw secondAttempt.error;
    }
  }

  private async connectWithTransientRetries(
    connection: MCPConnection,
  ): Promise<OAuthReconnectResult> {
    let result: OAuthReconnectResult | undefined;
    for (let attempt = 1; attempt <= OAUTH_RECOVERY_RECONNECT_ATTEMPTS; attempt++) {
      result = await this.connectOnceAfterOAuth(connection);
      if (
        result.connected ||
        result.oauthHandled ||
        connection.isOAuthAuthenticationError(result.error) ||
        attempt === OAUTH_RECOVERY_RECONNECT_ATTEMPTS
      ) {
        return result;
      }
      await this.waitForOAuthReconnectRetry(attempt);
    }
    return result!;
  }

  private waitForOAuthReconnectRetry(attempt: number): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, OAUTH_RECOVERY_RECONNECT_DELAY_MS * attempt);
    });
  }

  private async connectOnceAfterOAuth(connection: MCPConnection): Promise<OAuthReconnectResult> {
    let oauthHandled = false;
    let source: t.OAuthHandledSource | undefined;
    const handleOAuth = (handledSource?: t.OAuthHandledSource) => {
      oauthHandled = true;
      source = handledSource;
    };
    connection.on('oauthHandled', handleOAuth);
    try {
      await connection.connect();
      return { connected: true };
    } catch (error) {
      return { connected: false, error, oauthHandled, source };
    } finally {
      connection.off('oauthHandled', handleOAuth);
    }
  }

  private waitForOAuthRecovery(
    connection: MCPConnection,
    requestRecovery: () => boolean,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout);
        connection.off('oauthHandled', handleSuccess);
        connection.off('oauthFailed', handleFailure);
      };
      const handleSuccess = () => {
        cleanup();
        resolve();
      };
      const handleFailure = (oauthError: Error) => {
        cleanup();
        reject(oauthError);
      };
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error(`OAuth recovery timeout after ${mcpConfig.OAUTH_HANDLING_TIMEOUT}ms`));
      }, mcpConfig.OAUTH_HANDLING_TIMEOUT);

      connection.once('oauthHandled', handleSuccess);
      connection.once('oauthFailed', handleFailure);

      let recoveryRequested: boolean;
      try {
        recoveryRequested = requestRecovery();
      } catch (error) {
        cleanup();
        reject(error);
        return;
      }
      if (recoveryRequested) {
        return;
      }
      cleanup();
      reject(new Error('OAuth recovery requested without an active request handler'));
    });
  }

  public clearResourceUriCache(serverName?: string, userId?: string): void {
    if (serverName) {
      for (const key of this.resourceUriCache.keys()) {
        const [keyServerName, keyUserId] = JSON.parse(key) as [string, string | null, string];
        if (keyServerName === serverName && (userId == null || keyUserId === userId)) {
          this.resourceUriCache.delete(key);
          this.appHiddenToolCache.delete(key);
          this.appOnlyToolCache.delete(key);
          this.knownToolNamesCache.delete(key);
          this.toolHintsCache.delete(key);
          this.toolInputSchemaCache.delete(key);
          this.toolCacheConnStamp.delete(key);
        }
      }
    } else {
      this.resourceUriCache.clear();
      this.appHiddenToolCache.clear();
      this.appOnlyToolCache.clear();
      this.knownToolNamesCache.clear();
      this.toolHintsCache.clear();
      this.toolInputSchemaCache.clear();
      this.toolCacheConnStamp.clear();
    }
  }

  /**
   * App-level connections can be recreated when a server config changes, so cached tool metadata
   * is only valid while it was built from the current connection instance.
   */
  private connStamp(connection: MCPConnection): string {
    return `${connection.createdAt}:${connection.toolListVersion}`;
  }

  /**
   * Scope for the tool-metadata caches. An app-level connection is shared
   * by every user, and nothing clears its entries (`removeUserConnection` only runs for user-scoped
   * connections), so keying it per user would retain one entry set per user for the process lifetime.
   * User-scoped connections (OAuth/OBO/customUserVars/runtime placeholders) are distinct connections
   * that can expose different tools and different visibility per user, so those keep their per-user
   * key. Decided by connection identity rather than by re-deriving the config's connection scope.
   */
  private cacheScope(serverName: string, connection: MCPConnection, userId?: string): string {
    if (this.appConnections?.getPooledConnection(serverName) === connection) {
      return JSON.stringify([serverName, null, STANDARD_MCP_CAPABILITY_PROFILE]);
    }
    return JSON.stringify([serverName, userId ?? null, connection.capabilityProfile]);
  }

  private isToolCacheFresh(cacheKey: string, connection: MCPConnection): boolean {
    return (
      this.knownToolNamesCache.has(cacheKey) &&
      this.toolCacheConnStamp.get(cacheKey) === this.connStamp(connection)
    );
  }

  protected override removeUserConnection(
    userId: string,
    serverName: string,
    capabilityProfile: MCPClientCapabilityProfile,
  ): void {
    this.clearResourceUriCache(serverName, userId);
    super.removeUserConnection(userId, serverName, capabilityProfile);
  }

  private async buildToolCaches(
    connection: MCPConnection,
    signal?: AbortSignal,
  ): Promise<{
    serverMap: Map<string, { uri: string }>;
    appHidden: Set<string>;
    appOnly: Set<string>;
    knownNames: Set<string>;
    toolSchemas: Map<string, Record<string, unknown>>;
    toolHints: ToolHintsEntry;
    complete: boolean;
    connectionStamp: string;
  }> {
    const { tools, complete, silent } = await connection.fetchOrderedToolsSnapshot(
      undefined,
      signal,
    );
    const connectionStamp = this.connStamp(connection);
    const serverMap = new Map<string, { uri: string }>();
    const appHidden = new Set<string>();
    const appOnly = new Set<string>();
    const knownNames = new Set<string>();
    const toolSchemas = new Map<string, Record<string, unknown>>();
    const hints = new Map<string, MCPToolHints>();
    for (const tool of tools) {
      knownNames.add(tool.name);
      hints.set(tool.name, {
        readOnly: tool.annotations?.readOnlyHint,
        destructive: tool.annotations?.destructiveHint,
      });
      if (tool.inputSchema && typeof tool.inputSchema === 'object') {
        toolSchemas.set(tool.name, tool.inputSchema as Record<string, unknown>);
      }
      if (isToolHiddenFromApp(tool)) {
        appHidden.add(tool.name);
      } else if (isToolHiddenFromModel(tool)) {
        appOnly.add(tool.name);
      }
      // A malformed `_meta.ui.resourceUri` on one tool only disables that tool's UI metadata,
      // never aborting discovery for the whole server.
      try {
        const uri = getToolUiResourceUri(tool);
        if (uri) {
          serverMap.set(tool.name, { uri });
        }
      } catch (error) {
        logger.warn(`[MCP] Ignoring invalid UI resource metadata on tool "${tool.name}":`, error);
      }
    }
    return {
      serverMap,
      appHidden,
      appOnly,
      knownNames,
      toolSchemas,
      toolHints: { hints, isServerSilent: silent === true },
      complete,
      connectionStamp,
    };
  }

  private async populateToolCaches(
    connection: MCPConnection,
    cacheKey: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const {
      serverMap,
      appHidden,
      appOnly,
      knownNames,
      toolSchemas,
      toolHints,
      complete,
      connectionStamp,
    } = await this.buildToolCaches(connection, signal);
    // These caches validate app tool calls and associate tools with their declared UI resource, so
    // a page missing from a partial `tools/list` is a false denial rather than a missing feature. An incomplete
    // snapshot (and an empty one, which a transient failure and a genuinely tool-less server both
    // produce) is left unpublished so the next call re-fetches instead of denying until reconnect.
    // A snapshot truncated by a tools/list budget cap reports complete and is cached, for the same
    // reason the advertisement snapshot caches its cap-truncated form: it is reproducible, so
    // re-fetching it on every call pays the full listing cost without widening the result.
    if (!complete || knownNames.size === 0 || connectionStamp !== this.connStamp(connection)) {
      return;
    }
    this.resourceUriCache.set(cacheKey, serverMap);
    this.appHiddenToolCache.set(cacheKey, appHidden);
    this.appOnlyToolCache.set(cacheKey, appOnly);
    this.knownToolNamesCache.set(cacheKey, knownNames);
    this.toolHintsCache.set(cacheKey, toolHints);
    this.toolInputSchemaCache.set(cacheKey, toolSchemas);
    this.toolCacheConnStamp.set(cacheKey, connectionStamp);
  }

  private async getToolInputSchema(
    connection: MCPConnection,
    serverName: string,
    toolName: string,
    userId?: string,
    requestScoped = false,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | undefined> {
    if (requestScoped) {
      const { toolSchemas, complete, connectionStamp } = await this.buildToolCaches(
        connection,
        signal,
      );
      if (!complete || connectionStamp !== this.connStamp(connection)) {
        return undefined;
      }
      return toolSchemas.get(toolName);
    }
    const cacheKey = this.cacheScope(serverName, connection, userId);
    if (!this.isToolCacheFresh(cacheKey, connection)) {
      await this.populateToolCaches(connection, cacheKey, signal);
    }
    if (!this.isToolCacheFresh(cacheKey, connection)) {
      return undefined;
    }
    return this.toolInputSchemaCache.get(cacheKey)?.get(toolName);
  }

  private async getResourceMeta(
    connection: MCPConnection,
    serverName: string,
    toolName: string,
    userId?: string,
    requestScoped = false,
    signal?: AbortSignal,
  ): Promise<{ uri: string } | undefined> {
    // Request-scoped servers may expose different tool metadata per request, so their
    // resourceUri/visibility must not be reused from the serverName:userId cache.
    if (requestScoped) {
      const { serverMap, complete, connectionStamp } = await this.buildToolCaches(
        connection,
        signal,
      );
      if (!complete || connectionStamp !== this.connStamp(connection)) {
        return undefined;
      }
      return serverMap.get(toolName);
    }
    const cacheKey = this.cacheScope(serverName, connection, userId);
    if (!this.isToolCacheFresh(cacheKey, connection)) {
      await this.populateToolCaches(connection, cacheKey, signal);
    }
    if (!this.isToolCacheFresh(cacheKey, connection)) {
      return undefined;
    }
    return this.resourceUriCache.get(cacheKey)?.get(toolName);
  }

  /**
   * Calls a tool on an MCP server, using either a user-specific connection
   * (if userId is provided) or an app-level connection. Updates the last activity timestamp
   * for user-specific connections upon successful call initiation.
   *
   * @param graphTokenResolver - Optional function to resolve Graph API tokens via OBO flow.
   *   When provided and the server config contains `{{LIBRECHAT_GRAPH_ACCESS_TOKEN}}` placeholders,
   *   they will be resolved to actual Graph API tokens before the tool call.
   */
  async callTool({
    turnUsage,
    user,
    scheduledBearerInvocation,
    serverName,
    serverConfig: providedConfig,
    toolName,
    provider,
    toolArguments,
    options,
    tokenMethods,
    requestBody,
    requestScopedConnections,
    flowManager,
    oauthStart,
    oauthEnd,
    customUserVars,
    graphTokenResolver,
    oboTokenResolver,
    oboTrustChecker,
    upstreamTokenProvider,
    upstreamTokenProviderResolver,
    oboIdentityContext,
    onOAuthCredentialsChanged,
    onOAuthCredentialsChanging,
    mcpApps,
    imageInputMimeTypes,
    fileTransferPolicy,
    saveMCPFile,
    detectMCPFileType,
    reserveMCPFileDestination,
    sandboxDirectory,
    scheduledMCPInvocation,
    unattended,
    agent,
    readServerKey,
    findPluginAuthsByKeys,
    question,
    keptCalls,
  }: {
    turnUsage?: TurnUsage;
    /** Set where someone is there to answer the server and the run can wait for it. */
    question?: MCPQuestionAccess;
    /** Where an answer finds a call that another process keeps open for it. */
    keptCalls?: KeptCallFlows;
    /** The agent running the tool; it limits an App opened by someone who only has the agent. */
    agent?: MCPAppAgent;
    /** See {@link t.UserConnectionContext.unattended}. */
    unattended?: boolean;
    scheduledBearerInvocation?: ScheduledMCPBearerInvocation;
    /** The grant a run acts under, whether a schedule's or an API key's. */
    scheduledMCPInvocation?: RunGrantInvocation<RunGrantIdentity>;
    user?: IUser;
    serverName: string;
    /** Pre-resolved config from tool creation context — avoids readThrough TTL and cross-tenant issues */
    serverConfig?: t.ParsedServerConfig;
    toolName: string;
    provider: t.Provider;
    toolArguments?: Record<string, unknown>;
    options?: RequestOptions;
    requestBody?: RequestBody;
    requestScopedConnections?: t.RequestScopedMCPConnectionStore;
    tokenMethods?: TokenMethods;
    customUserVars?: Record<string, string>;
    /** Reads the values of the agent, where `serverConfig` is bound to one. */
    readServerKey?: ServerKeyReader;
    /** Reads the saved values again for this call; `customUserVars` may date from the turn's start. */
    findPluginAuthsByKeys?: PluginAuthMethods['findPluginAuthsByKeys'];
    flowManager: FlowStateManager<MCPOAuthTokens | null>;
    oauthStart?: t.OAuthStartHandler;
    oauthEnd?: () => Promise<void>;
    graphTokenResolver?: GraphTokenResolver;
    oboTokenResolver?: OboTokenResolver;
    oboTrustChecker?: OboTrustChecker;
    upstreamTokenProvider?: UpstreamTokenProvider;
    upstreamTokenProviderResolver?: UpstreamTokenProviderResolver;
    oboIdentityContext?: AuthIdentityContext;
    onOAuthCredentialsChanged?: t.UserConnectionContext['onOAuthCredentialsChanged'];
    onOAuthCredentialsChanging?: t.UserConnectionContext['onOAuthCredentialsChanging'];
    mcpApps?: TMCPAppsPolicy;
    /** Image MIME types the request's endpoint accepts as input; see `resolveMCPImageInputMimeTypes`. */
    imageInputMimeTypes?: readonly string[];
    /** Deployment-level MCP file transfer config (`mcpSettings.fileTransfer`). */
    fileTransferPolicy?: TMCPFileTransferConfig;
    /** Host persistence adapter for transferring qualifying embedded binary resources. */
    saveMCPFile?: MCPFileTransferSaver;
    /** Optional magic-byte MIME detector for verifying transferred binary payloads. */
    detectMCPFileType?: MCPFileTransferMimeDetector;
    /** Optional destination planner reserving collision-free code-sandbox paths before advertisement. */
    reserveMCPFileDestination?: MCPFileDestinationResolver;
    /** Sandbox directory advertised to the model for transferred files (defaults to `/mnt/data`). */
    sandboxDirectory?: string;
  }): Promise<t.FormattedToolResponse> {
    if (scheduledBearerInvocation) requestScopedConnections = scheduledBearerInvocation.context;
    const userId = user?.id;
    const enforceSchedule =
      scheduledMCPInvocation != null && scheduledMCPInvocation.enrolled !== false;
    let capabilityProfile = resolveMCPClientCapabilityProfile(mcpApps);
    const logPrefix = userId ? `[MCP][User: ${userId}][${serverName}]` : `[MCP][${serverName}]`;
    /** The run's subject stops trusting what it knew of this server for the owner. */
    const rejected = () => scheduledMCPInvocation?.rejected?.(serverName);
    if (unattended) {
      const guard = this.guardUnattended(options?.signal, logPrefix, rejected);
      ({ oauthStart, oauthEnd } = guard);
      options = { ...options, signal: guard.signal };
    }
    this.bindRequestScopedConnectionStore(requestScopedConnections);
    const keep = userId ? question?.keep : undefined;
    const owner = userId &&
      keep && { userId, tenantId: user?.tenantId, serverName, toolName, callId: keep.callId };
    const keptState = isKeptCall(question?.reply?.state) ? question.reply.state : undefined;
    let isAnswerGiven = false;
    /** The usual connection, while one that can answer is opened beside it. */
    let usual: MCPConnection | undefined;
    let recoveryTakeoverConsumed = false;
    const directBearerRecoveryState: t.DirectBearerRecoveryState = { attempted: false };
    while (true) {
      /** User-specific connection */
      let connection: MCPConnection | undefined;
      let checkedOutTarget: t.MCPConnectionTarget | undefined;
      let connectionRetained = false;
      let deferredDisposalHeld = false;
      let attachSharedOAuthHandler: ((relay: OAuthLifecycleRelay) => () => void) | undefined;
      let disposeAfterCall = false;
      /** Takes the values of the agent out of everything this call hands out. */
      let redact: Redactor | undefined;
      /** A report may name them too, and this is the last place that knows them. */
      const report = options?.onprogress;
      const onprogress: typeof report =
        report &&
        ((progress) => {
          redact?.(progress);
          report(progress);
        });
      const retainConnectionLease = () => {
        if (!connection || connectionRetained) {
          return;
        }
        this.retainConnection(connection);
        connectionRetained = true;
      };
      const releaseConnectionLease = async (preserveDisposalHold = false) => {
        if (!connection || !connectionRetained) {
          return;
        }
        if (deferredDisposalHeld && !preserveDisposalHold) {
          await this.releaseDeferredConnectionDisposal(connection);
          deferredDisposalHeld = false;
        }
        connectionRetained = false;
        await this.releaseConnection(connection);
      };
      const waitForRecoveryWithoutLease = async (startRecovery: () => Promise<void>) => {
        const recovery = startRecovery();
        // Keep an eviction marker across the temporary lease gap and transfer that
        // responsibility back to this caller after recovery. An unrelated final
        // borrower may disconnect the old client, but cannot consume the marker.
        if (!deferredDisposalHeld) {
          this.holdDeferredConnectionDisposal(connection!);
          deferredDisposalHeld = true;
        }
        await releaseConnectionLease(true);
        try {
          await recovery;
        } finally {
          retainConnectionLease();
        }
      };

      try {
        if (findPluginAuthsByKeys && userId) {
          const config = providedConfig ?? (await this.getPrincipalServerConfig(serverName, user));
          if (config && (config.agentKey || hasCustomUserVars(config))) {
            customUserVars = await loadCurrentUserVars({
              userId,
              serverName,
              readServerKey,
              serverConfig: config,
              findPluginAuthsByKeys,
            });
            if (config.agentKey) redact = createRedactor(getServerSecrets(config, customUserVars));
            options?.signal?.throwIfAborted();
          }
        } else if (providedConfig?.agentKey && customUserVars) {
          redact = createRedactor(getServerSecrets(providedConfig, customUserVars));
        }
        let awaitedCheckoutRecovery: Promise<void> | undefined;
        while (true) {
          ({ connection, connectionTarget: checkedOutTarget } = await this.checkoutConnection({
            serverName,
            toolName,
            user,
            flowManager,
            tokenMethods,
            oauthStart,
            oauthEnd,
            oboTokenResolver,
            oboTrustChecker,
            upstreamTokenProvider,
            upstreamTokenProviderResolver,
            oboIdentityContext,
            onOAuthCredentialsChanged,
            onOAuthCredentialsChanging,
            graphTokenResolver,
            signal: options?.signal,
            customUserVars,
            requestBody,
            requestScopedConnections,
            serverConfig: providedConfig,
            directBearerRecoveryState,
            capabilityProfile,
          }));
          retainConnectionLease();
          const checkoutRecovery = this.oauthRecoveries.get(connection);
          if (!checkoutRecovery || checkoutRecovery.promise === awaitedCheckoutRecovery) {
            break;
          }
          if (checkoutRecovery.directBearerRecoveryConsumed) {
            directBearerRecoveryState.attempted = true;
          }
          if (checkoutRecovery.callbacks) {
            await checkoutRecovery.callbacks.add({
              oauthStart,
              oauthEnd,
              flowManager,
              userId: userId!,
              serverName,
            });
          }
          awaitedCheckoutRecovery = checkoutRecovery.promise;
          await releaseConnectionLease();
          try {
            await this.waitForConnectionRecovery(checkoutRecovery.promise, options?.signal);
            if (checkoutRecovery.directBearerRecoveryState) {
              Object.assign(directBearerRecoveryState, checkoutRecovery.directBearerRecoveryState);
            }
          } catch (recoveryError) {
            if (
              options?.signal?.aborted ||
              recoveryTakeoverConsumed ||
              !this.claimRecoveryTakeover(checkoutRecovery)
            ) {
              throw recoveryError;
            }
            recoveryTakeoverConsumed = true;
            if (this.oauthRecoveries.get(connection) === checkoutRecovery) {
              this.oauthRecoveries.delete(connection);
            }
            continue;
          }
        }

        const registry = MCPServersRegistry.getInstance();
        const declaredConfig =
          providedConfig ?? (await this.getPrincipalServerConfig(serverName, user));
        /** Folded in before scope detection, Graph preprocessing and
         *  direct-bearer resolution, so this pipeline sees the same single
         *  header map the factory does. */
        const rawConfig = declaredConfig && (await openServer(applyRequestHeaders(declaredConfig)));
        if (!rawConfig || !declaredConfig) {
          throw new McpError(
            ErrorCode.InvalidRequest,
            `${logPrefix} Configuration for server "${serverName}" not found.`,
          );
        }
        if (
          !isToolAllowed(toolName, declaredConfig.toolFilter) ||
          !isToolAllowed(toolName, connection.toolFilter)
        ) {
          throw new McpError(
            ErrorCode.InvalidRequest,
            `${logPrefix} Tool "${toolName}" is not allowed on server "${serverName}".`,
          );
        }
        const isDbSourced = isUserSourced(rawConfig);
        const ephemeralConnection = !!userId && requiresEphemeralUserConnection(rawConfig);
        disposeAfterCall = ephemeralConnection && !requestScopedConnections;
        if (canAnswer(capabilityProfile)) {
          usual = undefined;
        } else if (
          keep &&
          keep.maxCalls > 0 &&
          !keptState &&
          !ephemeralConnection &&
          !declaredConfig.agentKey &&
          connection.asksInCalls &&
          !this.unanswered.has(connection)
        ) {
          usual = connection;
          capabilityProfile = withAnswers(capabilityProfile);
          continue;
        }

        /** Plugin-authored placeholders must not resolve against the user's Graph token. */
        const graphProcessedConfig =
          isDbSourced || isPluginSourced(rawConfig)
            ? (rawConfig as t.MCPOptions)
            : await preProcessGraphTokens(rawConfig as t.MCPOptions, {
                user,
                serverName,
                graphTokenResolver,
                oboIdentityContext,
                upstreamTokenProvider,
                upstreamTokenProviderResolver,
                signal: options?.signal,
                scopes: process.env.GRAPH_API_SCOPES,
              });
        const directBearerRecovery = usesDirectOpenIDBearerRecovery(rawConfig);
        const scheduledConfig = await resolveScheduledMCPBearerConfig({
          user,
          serverName,
          config: declaredConfig,
          context: requestScopedConnections,
          signal: options?.signal,
        });
        const bearerConfig = await resolveDirectOpenIDBearerConfig({
          config:
            scheduledConfig === declaredConfig
              ? graphProcessedConfig
              : applyRequestHeaders(await openServer(scheduledConfig)),
          upstreamTokenProvider,
          resolvedConfig: directBearerRecoveryState.resolvedConfig,
          signal: options?.signal,
        });
        const currentOptions = processMCPEnv({
          user,
          body: requestBody,
          dbSourced: isDbSourced,
          options: bearerConfig,
          customUserVars,
        });

        const resolvedHeaders: Record<string, string> =
          'headers' in currentOptions ? { ...(currentOptions.headers || {}) } : {};

        const oboConfig = rawConfig.obo;
        const usesObo = Boolean(oboConfig && oboTokenResolver && user);
        let oboUpstreamTokenProvider = upstreamTokenProvider;
        let currentOboToken: string | undefined;
        let oboForceRefreshed = false;

        const resolveObo = async (forceRefresh: boolean): Promise<MCPOAuthTokens> => {
          if (!oboUpstreamTokenProvider && upstreamTokenProviderResolver) {
            oboUpstreamTokenProvider = createLazyOboUpstreamTokenProvider(
              upstreamTokenProviderResolver,
              options?.signal,
              { mcpServer: serverName, scopes: getExchangeTarget(oboConfig!) },
            );
          }
          let oboTokens: MCPOAuthTokens;
          try {
            oboTokens = await getServerToken({
              user: user!,
              serverName,
              forceRefresh,
              server: rawConfig,
              target: getExchangeTarget(oboConfig!),
              resolver: oboTokenResolver!,
              trustChecker: oboTrustChecker,
              identityContext: oboIdentityContext,
              upstreamTokenProvider: oboUpstreamTokenProvider,
              signal: options?.signal,
            });
          } catch (error) {
            if (error instanceof OboNotTrustedError) {
              logger.warn(
                `${logPrefix} OBO config not trusted (author lacks ${PermissionTypes.MCP_SERVERS}.${Permissions.CONFIGURE_OBO}); refusing to mint a downstream token`,
              );
              throw new McpError(
                ErrorCode.InternalError,
                `${logPrefix} OBO is not permitted for server "${serverName}". The user who configured it no longer has permission to use OBO.`,
              );
            }
            if (error instanceof OboTokenResolutionError) {
              const failure = new McpError(
                ErrorCode.InternalError,
                createOboToolCallErrorMessage(logPrefix, toolName, error),
              );
              if (error.reason === 'missing_upstream_provider') {
                throw Object.assign(failure, { cause: error });
              }
              throw failure;
            }
            throw error;
          }

          if (!oboTokens.access_token) {
            throw new McpError(
              ErrorCode.InternalError,
              `${logPrefix} OBO token refresh failed. Cannot execute tool ${toolName}. Re-authenticate the user and retry.`,
            );
          }
          if (forceRefresh) {
            connection!.clearOboTokenRejected?.(oboTokens.access_token);
          }
          return oboTokens;
        };

        const installOboTokens = (oboTokens: MCPOAuthTokens): void => {
          currentOboToken = oboTokens.access_token;
          resolvedHeaders['Authorization'] = `Bearer ${oboTokens.access_token}`;
          /**
           * Runtime request headers do not reach a legacy SSE connection's event
           * stream: `eventSourceInit.fetch` bypasses `createFetchFunction` and sends
           * the headers `constructTransport` captured from `oauthTokens`. Without
           * this the next transport rebuild re-bakes the rejected bearer, 401s, and
           * retires a connection that had already recovered.
           */
          connection!.setOAuthTokens(oboTokens);
        };

        const recoverRejectedObo = async (): Promise<void> => {
          const cached = await resolveObo(false);
          if (!connection!.isOboTokenRejected?.(cached.access_token)) {
            installOboTokens(cached);
            return;
          }
          oboForceRefreshed = true;
          installOboTokens(await resolveObo(true));
        };

        const recoverOboAfterRejection = async (): Promise<void> => {
          const wasAlreadyRejected = connection!.isOboTokenRejected?.(currentOboToken) === true;
          connection!.markOboTokenRejected?.(currentOboToken);
          if (wasAlreadyRejected) {
            await recoverRejectedObo();
            return;
          }
          await applyOboAuthorization(true);
        };

        /**
         * Resolves the downstream token for this call and installs it as the request
         * bearer. `forceRefresh` bypasses the resolver's cache, which is what a
         * rejected credential needs: a revoked or scope-invalidated token is still
         * inside its cached lifetime, so a cached read returns the same dead bearer.
         */
        const applyOboAuthorization = async (forceRefresh: boolean): Promise<void> => {
          if (!oboConfig || !oboTokenResolver || !user) {
            return;
          }
          if (forceRefresh) {
            oboForceRefreshed = true;
            installOboTokens(await resolveObo(true));
            return;
          }
          const oboTokens = await resolveObo(false);
          if (connection!.isOboTokenRejected?.(oboTokens.access_token)) {
            await recoverRejectedObo();
            return;
          }
          installOboTokens(oboTokens);
        };

        /** Resolve the current OBO token for this tool call; the resolver may serve cached tokens. */
        await applyOboAuthorization(false);
        if (
          userId &&
          user &&
          oauthStart &&
          flowManager &&
          (isOAuthServer(currentOptions) || connection.usesOAuth())
        ) {
          const { allowedDomains, allowedAddresses, useSSRFProtection } =
            await registry.resolveAllowlists({ userId, role: user?.role });
          attachSharedOAuthHandler = (relay) =>
            MCPConnectionFactory.attachRequestOAuthHandler(
              {
                serverName,
                serverConfig: currentOptions,
                serverDefinition: declaredConfig,
                dbSourced: isDbSourced,
                skipEnvProcessing: true,
                useSSRFProtection,
                allowedDomains,
                allowedAddresses,
                capabilityProfile,
              },
              {
                useOAuth: true,
                user,
                flowManager,
                tokenMethods,
                oauthStart: relay.start,
                oauthEnd: relay.end,
                customUserVars,
                requestBody,
                onOAuthCredentialsChanged,
                onOAuthCredentialsChanging,
                onOAuthCredentialsInvalidated: () =>
                  getMCPToolsChangedGeneration({ userId, serverName }),
              },
              connection!,
            );
        }

        if (usesObo && !oboForceRefreshed && connection.isOboTokenRejected?.(currentOboToken)) {
          await recoverRejectedObo();
        }

        connection.setRequestHeaders(resolvedHeaders);

        const checkedCredentialSetId = connection.getOAuthCredentialSetId?.();
        let connectionIsActive = await withMCPRequestHeaders(connection, resolvedHeaders, () =>
          connection!.isConnected(options?.signal),
        );
        let recordedCredentialSetId = connection.getLastConnectionCheckCredentialSetId?.();
        let connectionCheckError = connectionIsActive
          ? undefined
          : connection.getLastConnectionCheckError();

        if (
          !connectionIsActive &&
          usesObo &&
          !oboForceRefreshed &&
          connection.isOAuthAuthenticationError(connectionCheckError)
        ) {
          logger.info(
            `${logPrefix}[${toolName}] OBO token rejected during connection check; re-exchanging`,
          );
          await recoverOboAfterRejection();
          connection.setRequestHeaders(resolvedHeaders);
          connectionIsActive = await withMCPRequestHeaders(connection, resolvedHeaders, () =>
            connection!.isConnected(options?.signal),
          );
          recordedCredentialSetId = connection.getLastConnectionCheckCredentialSetId?.();
          connectionCheckError = connectionIsActive
            ? undefined
            : connection.getLastConnectionCheckError();
        }

        if (
          !connectionIsActive &&
          (!userId || !connection.isOAuthAuthenticationError(connectionCheckError))
        ) {
          /** May happen if getUserConnection failed silently or app connection dropped */
          throw new McpError(
            ErrorCode.InternalError,
            `${logPrefix} Connection is not active. Cannot execute tool ${toolName}.`,
          );
        }

        if (
          !connectionIsActive &&
          directBearerRecovery &&
          userId &&
          user &&
          isMCPTransportAuthenticationError(connectionCheckError)
        ) {
          if (directBearerRecoveryState.attempted) {
            throw new MCPAuthenticationRejectedError(serverName, false, connectionCheckError);
          }
          if (isScheduledMCPBearer(requestScopedConnections))
            throw createScheduledMCPTransportError(
              connectionCheckError,
              serverName,
              scheduledBearerInvocation?.agentId,
            );
          directBearerRecoveryState.attempted = true;
          const recovery = this.recoverDirectOpenIDBearerConnection({
            connection,
            serverName,
            serverConfig: declaredConfig,
            user,
            flowManager,
            tokenMethods,
            oauthStart,
            oauthEnd,
            customUserVars,
            requestBody,
            requestScopedConnections,
            graphTokenResolver,
            upstreamTokenProvider,
            upstreamTokenProviderResolver,
            oboIdentityContext,
            onOAuthCredentialsChanged,
            onOAuthCredentialsChanging,
            signal: options?.signal,
            directBearerRecoveryState,
          });
          await releaseConnectionLease();
          await recovery;
          continue;
        }

        if (!connectionIsActive) {
          if (usesObo && connection.isOAuthAuthenticationError(connectionCheckError)) {
            throw connectionCheckError;
          }
          const requestOAuthHandler = attachSharedOAuthHandler;
          if (!requestOAuthHandler || !userId) {
            throw new McpError(
              ErrorCode.InternalError,
              `${logPrefix} Connection is not active. Cannot execute tool ${toolName}.`,
            );
          }

          try {
            await waitForRecoveryWithoutLease(() =>
              this.recoverOAuthConnection(
                connection!,
                connectionCheckError,
                serverName,
                userId,
                requestOAuthHandler,
                oauthStart,
                oauthEnd,
                flowManager,
                options?.signal,
                !recoveryTakeoverConsumed,
                recordedCredentialSetId !== undefined
                  ? recordedCredentialSetId
                  : checkedCredentialSetId,
              ),
            );
          } catch (recoveryError) {
            if (recoveryError instanceof OAuthRecoveryTakeoverRequired) {
              throw recoveryError;
            }
            if (options?.signal?.aborted) {
              throw recoveryError;
            }
            logger.warn(
              `${logPrefix}[${toolName}] Connection-check OAuth recovery failed`,
              recoveryError,
            );
            throw connectionCheckError;
          }
        }

        let effectiveArguments = toolArguments;
        if (declaredConfig.omitEmptyOptionalArgs === true && hasEmptyStringArg(toolArguments)) {
          const inputSchema = await withMCPRequestHeaders(connection, resolvedHeaders, () =>
            this.getToolInputSchema(
              connection!,
              serverName,
              toolName,
              userId,
              ephemeralConnection,
              options?.signal,
            ),
          );
          effectiveArguments = omitEmptyOptionalToolArgs(toolArguments, inputSchema);
        }

        const runToolRequest = async () => {
          await scheduledMCPInvocation?.authorize({
            user,
            serverName,
            serverConfig: declaredConfig,
            toolName,
            loadTools: () => connection!.fetchToolsSnapshot(undefined, options?.signal),
            signal: options?.signal,
            toolCallId: getToolApprovalTransportCallId(),
          });
          options?.signal?.throwIfAborted();
          await assertToolApprovalTransportEpoch(
            serverName,
            connection!.getOAuthApprovalEpoch?.() ?? null,
            true,
          );
          const { questionMeta } = connection!;
          const reply = question?.reply;
          const observe = (send: () => ReturnType<typeof followState<ToolResult>>) =>
            observeToolCall(turnUsage, serverName, declaredConfig, options?.signal, send);
          if (reply && owner && keptState) {
            isAnswerGiven = true;
            return withMCPRequestSignal(options?.signal, (signal) =>
              observe(() =>
                answerKeptCall(keptState, reply.answer, {
                  owner,
                  signal,
                  run: keep?.signal,
                  flows: keptCalls,
                  key: readTextKey(),
                  report: onprogress,
                  maxTimeoutMs: connection!.maxTimeout,
                }),
              ),
            );
          }
          if (reply && !questionMeta) assertLinksOpened(reply, serverName, toolName);
          const mayRequireLinks = question && !questionMeta && mayAskQuestions(declaredConfig);
          const send = (
            limits: RequestOptions,
            answer?: ReturnType<typeof toAnswerParams>,
          ): ReturnType<typeof followState<ToolResult>> => {
            const sent = connection!.request(
              {
                method: 'tools/call',
                params: {
                  name: toolName,
                  arguments: effectiveArguments,
                  ...answer,
                  ...(question && questionMeta && { _meta: questionMeta }),
                },
              },
              { timeout: connection!.timeout, ...options, ...limits, allowInputRequired: true },
            );
            if (!mayRequireLinks) return sent;
            return sent.catch((error: unknown) => {
              const asked = toLinkRequest(error);
              if (asked) return asked;
              throw error;
            });
          };
          if (keep && owner && user && !questionMeta && canAnswer(connection!.capabilityProfile)) {
            const used = connection!;
            const call = new KeptCall({
              owner,
              access: keep,
              flows: keptCalls,
              key: readTextKey(),
              connection: used,
              leases: flowManager,
              timeoutMs: used.timeout ?? DEFAULT_TOOL_TIMEOUT,
              maxTimeoutMs: used.maxTimeout,
              hold: () => {
                this.retainConnection(used);
                return () => this.releaseConnection(used);
              },
              watch: () =>
                this.watchAccess({
                  user,
                  serverName,
                  flowManager,
                  config: declaredConfig,
                  isAllowed: keep.isAllowed,
                }),
            });
            return withMCPRequestSignal(options?.signal, (signal) =>
              observe(() => {
                call.start(send);
                return call.next(signal, onprogress);
              }),
            );
          }
          return withMCPRequestSignal(
            options?.signal,
            (signal) =>
              observe(() =>
                withDeadline(connection!.maxTimeout, signal, (limits) =>
                  followState(
                    (answer) =>
                      send({ ...limits, onprogress: onprogress ?? limits.onprogress }, answer),
                    reply && questionMeta && toAnswerParams(reply),
                    { resend: connection!.resend, signal: limits.signal },
                  ),
                ),
              ),
            isScheduledMCPBearer(requestScopedConnections) && directBearerRecovery,
          );
        };

        const requestTool = async () => {
          let callHeaders = resolvedHeaders;
          if (isScheduledMCPBearer(requestScopedConnections) && directBearerRecovery) {
            if (!scheduledBearerInvocation)
              throw new ScheduledMCPBearerError('tool_policy_denied', serverName);
            const current = await scheduledBearerInvocation.resolve({
              user,
              serverName,
              config: declaredConfig,
              signal: options?.signal,
            });
            const bearerHeader = Object.entries(
              'headers' in current ? (current.headers ?? {}) : {},
            ).find(([name]) => name.toLowerCase() === 'authorization');
            if (!bearerHeader) throw new ScheduledMCPBearerError('binding_mismatch', serverName);
            callHeaders = {
              ...resolvedHeaders,
              [bearerHeader[0]]: bearerHeader[1],
            };
            connection!.setRequestHeaders(callHeaders);
          }
          return withMCPRequestHeaders(connection!, callHeaders, runToolRequest);
        };

        // Deliberately use `request`: the typed wrapper also enforces the tool's output schema and
        // rejects task-required tools, which would turn a server response into a host-side failure.
        const requestedCredentialSetId = connection.getOAuthCredentialSetId?.();
        let result: Awaited<ReturnType<typeof requestTool>>;
        try {
          result = await requestTool();
        } catch (error) {
          if (error instanceof RunGrantPolicyError) throw error;
          if (error instanceof MCPQuestionDeclinedError) throw error;
          if (isScheduledMCPBearer(requestScopedConnections) && directBearerRecovery) {
            if (isMCPTransportAuthenticationError(error)) {
              const failure = createScheduledMCPTransportError(
                error,
                serverName,
                scheduledBearerInvocation?.agentId,
              );
              rejectScheduledMCPBearer(
                requestScopedConnections,
                serverName,
                failure.failure.reason,
              );
              throw failure;
            }
            throw error;
          }
          if (enforceSchedule) {
            if (isMCPTransportAuthenticationError(error))
              throw new MCPAuthenticationRejectedError(serverName, false, error);
            throw error;
          }
          if (directBearerRecovery && user && isMCPTransportAuthenticationError(error)) {
            if (directBearerRecoveryState.attempted) {
              throw new MCPAuthenticationRejectedError(serverName, false, error);
            }
            directBearerRecoveryState.attempted = true;
            const recovery = this.recoverDirectOpenIDBearerConnection({
              connection,
              serverName,
              serverConfig: declaredConfig,
              user,
              flowManager,
              tokenMethods,
              oauthStart,
              oauthEnd,
              customUserVars,
              requestBody,
              requestScopedConnections,
              graphTokenResolver,
              upstreamTokenProvider,
              upstreamTokenProviderResolver,
              oboIdentityContext,
              onOAuthCredentialsChanged,
              onOAuthCredentialsChanging,
              signal: options?.signal,
              directBearerRecoveryState,
            });
            await releaseConnectionLease();
            await recovery;
            throw new MCPAuthenticationRejectedError(serverName, true, error);
          }
          /**
           * An OBO server rejecting the bearer mid-session is recoverable here and
           * nowhere else: the downstream token is minted from the upstream session
           * this request still holds, and `attachSharedOAuthHandler` is never set for
           * an OBO-only config, so the OAuth recovery below would rethrow untouched.
           * Without this the rejected token is re-served from cache on every later
           * call until it expires.
           */
          if (usesObo && !oboForceRefreshed && connection.isOAuthAuthenticationError(error)) {
            logger.info(
              `${logPrefix}[${toolName}] OBO token rejected by server; re-exchanging and retrying once`,
            );
            await recoverOboAfterRejection();
            connection.setRequestHeaders(resolvedHeaders);
            result = await requestTool();
          } else {
            const requestOAuthHandler = attachSharedOAuthHandler;
            if (!requestOAuthHandler || !userId) {
              throw error;
            }

            if (!connection.isOAuthAuthenticationError(error)) {
              throw error;
            }

            try {
              await waitForRecoveryWithoutLease(() =>
                this.recoverOAuthConnection(
                  connection!,
                  error,
                  serverName,
                  userId,
                  requestOAuthHandler,
                  oauthStart,
                  oauthEnd,
                  flowManager,
                  options?.signal,
                  !recoveryTakeoverConsumed,
                  requestedCredentialSetId,
                ),
              );
            } catch (recoveryError) {
              if (recoveryError instanceof OAuthRecoveryTakeoverRequired) {
                throw recoveryError;
              }
              if (options?.signal?.aborted) {
                throw recoveryError;
              }
              logger.warn(`${logPrefix}[${toolName}] Runtime OAuth recovery failed`, recoveryError);
              throw error;
            }
            result = await requestTool();
          }
        }
        const hasPersistentUserConnections =
          !!userId && (this.userConnections.get(userId)?.size ?? 0) > 0;
        if (!ephemeralConnection && hasPersistentUserConnections) {
          await this.updateUserLastActivity(userId);
        }
        this.checkIdleConnections();
        if (isInputRequiredResult(result)) {
          const { requestState } = result;
          redact?.(result);
          /** The state is stored and goes back as it came, so one that holds a key is refused. */
          const asked =
            requestState === result.requestState
              ? toQuestionError(result, serverName, toolName)
              : new MCPQuestionRefusedError(serverName, toolName, 'a secret to be stored');
          if (asked instanceof MCPQuestionRefusedError) dropKeptCall(requestState, keptCalls);
          throw asked;
        }
        const toolResult = result as t.MCPToolCallResponse;
        redact?.(toolResult);
        const admittedMCPApps = mcpApps ?? DEFAULT_MCP_APPS_POLICY;

        // The app routes reject OBO, Graph-token, and runtime body-placeholder configs, so do not
        // advertise an app bridge for a tool whose follow-up requests cannot be served.
        const appCompatible =
          !rawConfig ||
          (!rawConfig.obo &&
            !rawConfig.agentKey &&
            !(!isDbSourced && mcpOptionsContainGraphTokenPlaceholder(rawConfig as t.MCPOptions)) &&
            getMissingRuntimeBodyPlaceholderFields(rawConfig).length === 0);

        let resourceMeta: { uri: string } | undefined;
        if (admittedMCPApps.enabled && appCompatible && !options?.signal?.aborted) {
          try {
            resourceMeta = await this.getResourceMeta(
              connection,
              serverName,
              toolName,
              userId,
              requiresEphemeralUserConnection(rawConfig),
              options?.signal,
            );
          } catch (error) {
            if (
              isScheduledMCPBearer(requestScopedConnections) &&
              (error instanceof RunGrantPolicyError ||
                isMCPInitializationError(error, options?.signal))
            )
              throw error;
          }
        }
        if (options?.signal?.aborted) {
          resourceMeta = undefined;
        } else if (resourceMeta) {
          logger.debug(`[MCP][${serverName}][${toolName}] Found resourceUri: ${resourceMeta.uri}`);
        }

        let resolvedAppResource: t.ResourceContents | undefined;
        const appConnection = connection;
        if (resourceMeta && appConnection && !options?.signal?.aborted) {
          const resourceUri = resourceMeta.uri;
          try {
            const limits = getMCPAppOperationLimits(mcpApps?.operationLimits);
            const readResult = await withMCPRequestSignal(
              options?.signal,
              (callerSignal) =>
                this.appOperationBudget.run(
                  callerSignal ?? new AbortController().signal,
                  (signal) =>
                    appConnection.request(
                      { method: 'resources/read', params: { uri: resourceUri } },
                      {
                        timeout: Math.min(
                          appConnection.timeout ?? limits.timeoutMs,
                          limits.timeoutMs,
                        ),
                        maxTotalTimeout: limits.timeoutMs,
                        signal,
                      },
                    ),
                  limits,
                  user,
                ),
              isScheduledMCPBearer(requestScopedConnections) && directBearerRecovery,
            );
            if (!options?.signal?.aborted) {
              resolvedAppResource = selectResolvedAppResource(readResult.contents, resourceUri);
            }
            if (!resolvedAppResource) {
              logger.warn(
                `[MCP][${serverName}][${toolName}] App resource "${resourceUri}" did not return usable App content; retaining bound URI for a later read`,
              );
            }
          } catch (error) {
            if (
              isScheduledMCPBearer(requestScopedConnections) &&
              (error instanceof RunGrantPolicyError ||
                isMCPInitializationError(error, options?.signal))
            )
              throw error;
            if (!options?.signal?.aborted) {
              logger.warn(
                `[MCP][${serverName}][${toolName}] Could not resolve App resource "${resourceUri}"; retaining bound URI for a later read`,
                error,
              );
            }
            if (options?.signal?.aborted) {
              resourceMeta = undefined;
            }
          }
        }

        if (options?.signal?.aborted) {
          resourceMeta = undefined;
          resolvedAppResource = undefined;
        }

        const serverBinding =
          resourceMeta && connection && checkedOutTarget && userId && this.appBindingCodec
            ? this.appBindingCodec.create(
                this.getAppBindingSubject(
                  serverName,
                  userId,
                  user?.tenantId,
                  checkedOutTarget,
                  connection,
                ),
                checkedOutTarget.serverConfig.consumeOnly
                  ? createMCPAppScope({
                      agent,
                      serverName,
                      toolName,
                      resourceUri: resourceMeta.uri,
                    })
                  : undefined,
                { agentId: agent?.id, conversationId: requestBody?.conversationId },
              )
            : undefined;
        if (resourceMeta && !serverBinding) {
          resourceMeta = undefined;
          resolvedAppResource = undefined;
        }

        const effectiveFileTransfer = resolveMCPFileTransferPolicy(
          fileTransferPolicy,
          checkedOutTarget?.serverConfig?.fileTransfer ?? providedConfig?.fileTransfer,
        );
        const fileTransfers =
          toolResult?.isError !== true && effectiveFileTransfer.enabled && saveMCPFile != null
            ? await transferMCPToolResources({
                result: toolResult,
                policy: effectiveFileTransfer,
                serverName,
                toolName,
                saveFile: saveMCPFile,
                detectFileType: detectMCPFileType,
                reserveDestination: reserveMCPFileDestination,
                signal: options?.signal,
                conversationId:
                  requestBody?.conversationId && requestBody.conversationId !== Constants.NEW_CONVO
                    ? requestBody.conversationId
                    : undefined,
              })
            : undefined;

        return markMCPToolResultError(
          formatToolContent(
            toolResult,
            provider,
            appCompatible
              ? {
                  serverName,
                  toolName,
                  resourceUri: resourceMeta?.uri,
                  resolvedAppResource,
                  serverBinding,
                  toolArgs: effectiveArguments,
                  mcpApps: admittedMCPApps,
                  imageInputMimeTypes,
                  fileTransfers,
                  sandboxDirectory,
                }
              : {
                  mcpApps: admittedMCPApps,
                  imageInputMimeTypes,
                  fileTransfers,
                  sandboxDirectory,
                },
          ),
          toolResult?.isError === true,
        );
      } catch (thrown) {
        if (thrown instanceof MCPQuestionDeclinedError) {
          return formatToolContent({ content: [{ type: 'text', text: thrown.message }] }, provider);
        }
        const unanswered = !question && isAnswerNeeded(thrown);
        const failure = unanswered
          ? new MCPQuestionError({ server: serverName, questions: [] }, toolName)
          : thrown;
        const error = redact ? redact(failure) : failure;
        if (error instanceof OAuthRecoveryTakeoverRequired) {
          recoveryTakeoverConsumed = true;
          continue;
        }
        /** The answer stays behind, as when the person signed out while the question was open. */
        if (keptState && !isAnswerGiven) dropKeptCall(keptState, keptCalls);
        if (usual && !options?.signal?.aborted) {
          logger.warn(
            `${logPrefix} Could not open a connection for questions; using the usual one`,
          );
          this.unanswered.add(usual);
          usual = undefined;
          capabilityProfile = resolveMCPClientCapabilityProfile(mcpApps);
          continue;
        }
        /** A user Stop aborts the in-flight request; that rejection is the
         *  cancellation working, not a fault, so it stays out of the error log.
         *  The error must look like an abort too — a real failure can reject in
         *  the same tick as the Stop and has to stay visible. */
        if (isOwnedAbortError(error, options?.signal)) {
          logger.debug(`${logPrefix}[${toolName}] Tool call cancelled by user abort`);
          throw error;
        }
        if (isMCPQuestion(error)) {
          logger.debug(`${logPrefix}[${toolName}] The server needs an answer from the user`);
          throw error;
        }
        if (error instanceof MCPAuthenticationRejectedError) rejected();
        if (enforceSchedule && error instanceof MCPAuthenticationRejectedError) {
          throw new RunGrantPolicyError(
            'credential_rejected',
            serverName,
            scheduledMCPInvocation?.agentId,
          );
        }
        // Log with context and re-throw or handle as needed
        logger.error(`${logPrefix}[${toolName}] Tool call failed`, error);
        // Rethrowing allows the caller (createMCPTool) to handle the final user message
        throw error;
      } finally {
        await releaseConnectionLease();
        // Ephemeral connections are never stored in userConnections, so disposing
        // is the only cleanup needed; removing the map entry here could orphan a
        // still-connected cached connection from before a config change.
        if (disposeAfterCall && connection) {
          await this.disposeEvictedConnection(
            connection,
            `${logPrefix}[${toolName}] Ephemeral connection`,
          );
        }
      }
    }
  }

  private getAppServerConfig(context: MCPAppValidationContext): t.ParsedServerConfig {
    const { serverName, user, connectionTarget } = context;
    const { serverConfig: config } = connectionTarget;
    const logPrefix = `[MCP][User: ${user.id}][${serverName}]`;
    if (config.obo) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `${logPrefix} Server "${serverName}" requires per-call OBO token resolution which is not supported for app requests.`,
      );
    }
    if (!isUserSourced(config) && mcpOptionsContainGraphTokenPlaceholder(config as t.MCPOptions)) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `${logPrefix} Server "${serverName}" requires Graph API token resolution which is not supported for app requests.`,
      );
    }
    const missingBodyFields = getMissingRuntimeBodyPlaceholderFields(config);
    if (missingBodyFields.length > 0) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `${logPrefix} Server "${serverName}" requires request body field(s) (${missingBodyFields.join(', ')}) that are not available for app requests.`,
      );
    }
    return config;
  }

  /** Runs every View callback through the existing connection lease and direct-bearer recovery owner. */
  private async runAppOperation<TResult>(
    context: MCPAppOperationContext,
    operation: (
      connection: MCPConnection,
      options: RequestOptions,
      /** Sets the headers of this operation again, right before it sends something. */
      prepare: () => void,
    ) => Promise<TResult>,
    {
      config = this.getAppServerConfig(context),
      capabilityProfile = MCP_APPS_CAPABILITY_PROFILE,
      oauthStart,
      exchange,
    }: AppOperationOptions = {},
  ): Promise<TResult> {
    const {
      serverName,
      user,
      connectionTarget,
      customUserVars,
      flowManager,
      tokenMethods,
      upstreamTokenProvider,
      onOAuthCredentialsChanging,
      allowlists,
    } = context;
    const { signal } = context;
    const logPrefix = `[MCP][User: ${user.id}][${serverName}]`;
    const directBearerRecovery = usesDirectOpenIDBearerRecovery(config);
    const directBearerRecoveryState: t.DirectBearerRecoveryState = { attempted: false };
    let oauthRecoveryAttempted = false;
    let recoveryTakeoverConsumed = false;
    let tokens = await exchange?.getTokens(false);
    let hasExchangedAgain = false;

    while (true) {
      signal?.throwIfAborted();
      let connection: MCPConnection | undefined;
      let retained = false;
      let deferredDisposalHeld = false;
      const release = async (preserveDisposalHold = false) => {
        if (!connection || !retained) {
          return;
        }
        if (deferredDisposalHeld && !preserveDisposalHold) {
          await this.releaseDeferredConnectionDisposal(connection);
          deferredDisposalHeld = false;
        }
        retained = false;
        await this.releaseConnection(connection);
      };
      const retain = () => {
        if (!connection || retained) {
          return;
        }
        this.retainConnection(connection);
        retained = true;
      };
      const waitForRecoveryWithoutLease = async (startRecovery: () => Promise<void>) => {
        const recovery = startRecovery();
        if (!deferredDisposalHeld) {
          this.holdDeferredConnectionDisposal(connection!);
          deferredDisposalHeld = true;
        }
        await release(true);
        try {
          await recovery;
        } finally {
          retain();
        }
      };

      try {
        ({ connection } = await this.checkoutConnection({
          serverName,
          user,
          connectionTarget,
          customUserVars,
          flowManager,
          tokenMethods,
          upstreamTokenProvider,
          onOAuthCredentialsChanging,
          directBearerRecoveryState,
          signal,
          oauthStart,
          capabilityProfile,
          ...exchange?.connect,
          graphTokenResolver: tokens?.graph,
        }));
        retain();

        const activeRecovery = this.oauthRecoveries.get(connection);
        if (activeRecovery) {
          if (activeRecovery.directBearerRecoveryConsumed) {
            directBearerRecoveryState.attempted = true;
          }
          await release();
          await this.waitForConnectionRecovery(activeRecovery.promise, signal);
          if (activeRecovery.directBearerRecoveryState) {
            Object.assign(directBearerRecoveryState, activeRecovery.directBearerRecoveryState);
          }
          continue;
        }

        const bearerConfig = await resolveDirectOpenIDBearerConfig({
          config: config as t.MCPOptions,
          upstreamTokenProvider,
          resolvedConfig: directBearerRecoveryState.resolvedConfig,
          signal,
        });
        const currentOptions = processMCPEnv({
          user,
          dbSourced: isUserSourced(config),
          options: bearerConfig,
          customUserVars,
        });
        const headers: Record<string, string> =
          'headers' in currentOptions ? { ...(currentOptions.headers || {}) } : {};
        if (
          tokens?.obo?.access_token &&
          connection.isOboTokenRejected?.(tokens.obo.access_token) &&
          !hasExchangedAgain &&
          exchange
        ) {
          const cached = await exchange.getTokens(false);
          if (!connection.isOboTokenRejected?.(cached.obo?.access_token)) {
            tokens = cached;
          } else {
            hasExchangedAgain = true;
            const next = await exchange.getTokens(true);
            connection.clearOboTokenRejected?.(next.obo?.access_token);
            if (isReplaced(tokens, next)) {
              tokens = next;
            }
          }
        }
        /** At once: a chat of the same person may send its own request between two steps. */
        const complete = tokens ? authorizeHeaders(headers, tokens) : headers;
        connection.setRequestHeaders(complete);
        if (tokens?.obo) {
          connection.setOAuthTokens(tokens.obo);
        }
        this.assertAppServerBinding(
          context,
          connection,
          projectMCPAppRuntimeTarget(currentOptions),
        );
        const standardOAuth = isOAuthServer(currentOptions) || connection.usesOAuth();
        const attachSharedOAuthHandler = standardOAuth
          ? (relay: OAuthLifecycleRelay) =>
              MCPConnectionFactory.attachRequestOAuthHandler(
                {
                  serverName,
                  serverConfig: currentOptions,
                  dbSourced: isUserSourced(config),
                  skipEnvProcessing: true,
                  capabilityProfile,
                  ...allowlists,
                },
                {
                  useOAuth: true,
                  user,
                  flowManager,
                  tokenMethods,
                  oauthStart: relay.start,
                  oauthEnd: relay.end,
                  customUserVars,
                  onOAuthCredentialsChanging,
                },
                connection!,
              )
          : undefined;

        const recover = async (error: unknown): Promise<void> => {
          if (directBearerRecoveryState.attempted) {
            throw new MCPAuthenticationRejectedError(serverName, false, error);
          }
          directBearerRecoveryState.attempted = true;
          const recovery = this.recoverDirectOpenIDBearerConnection({
            connection: connection!,
            serverName,
            serverConfig: config,
            user,
            flowManager,
            tokenMethods,
            customUserVars,
            upstreamTokenProvider,
            onOAuthCredentialsChanging,
            signal,
            directBearerRecoveryState,
          });
          await release();
          await recovery;
        };
        const recoverOAuth = async (error: unknown): Promise<void> => {
          if (!attachSharedOAuthHandler) {
            throw new MCPAuthenticationRejectedError(serverName, false, error);
          }
          if (oauthRecoveryAttempted) {
            throw new MCPAuthenticationRejectedError(serverName, true, error);
          }
          oauthRecoveryAttempted = true;
          try {
            await waitForRecoveryWithoutLease(() =>
              this.recoverOAuthConnection(
                connection!,
                error,
                serverName,
                user.id,
                attachSharedOAuthHandler,
                oauthStart,
                undefined,
                flowManager,
                signal,
                !recoveryTakeoverConsumed,
              ),
            );
          } catch (recoveryError) {
            if (recoveryError instanceof OAuthRecoveryTakeoverRequired) {
              oauthRecoveryAttempted = false;
              throw recoveryError;
            }
            if (signal?.aborted) {
              throw recoveryError;
            }
            logger.warn(`${logPrefix} OAuth recovery failed`, recoveryError);
            throw new MCPAuthenticationRejectedError(serverName, false, error);
          }
        };

        const connected = await withMCPRequestHeaders(connection, complete, () =>
          connection!.isConnected(signal),
        );
        if (!connected) {
          const connectionError = connection.getLastConnectionCheckError();
          if (directBearerRecovery && isMCPTransportAuthenticationError(connectionError)) {
            await recover(connectionError);
            continue;
          }
          if (standardOAuth && connection.isOAuthAuthenticationError(connectionError)) {
            await recoverOAuth(connectionError);
            continue;
          }
          if (exchange && isAuthorizationRequired(connectionError)) {
            throw connectionError;
          }
          throw new McpError(ErrorCode.InternalError, `${logPrefix} Connection is not active.`);
        }

        let result: TResult;
        try {
          const operationTimeout = getMCPAppOperationLimits(context.operationLimits).timeoutMs;
          result = await withMCPRequestHeaders(connection, complete, () =>
            operation(
              connection!,
              {
                timeout: Math.min(connection!.timeout ?? operationTimeout, operationTimeout),
                maxTotalTimeout: operationTimeout,
                ...(signal ? { signal } : {}),
              },
              () => connection?.setRequestHeaders(complete),
            ),
          );
        } catch (error) {
          if (directBearerRecovery && isMCPTransportAuthenticationError(error)) {
            await recover(error);
            continue;
          }
          if (standardOAuth && connection.isOAuthAuthenticationError(error)) {
            await recoverOAuth(error);
            continue;
          }
          throw error;
        }

        if ((this.userConnections.get(user.id)?.size ?? 0) > 0) {
          await this.updateUserLastActivity(user.id);
        }
        this.checkIdleConnections();
        return result;
      } catch (error) {
        if (error instanceof OAuthRecoveryTakeoverRequired) {
          recoveryTakeoverConsumed = true;
          continue;
        }
        /** Making a connection has already tried this for the token of `obo`. */
        const isUntried = !hasExchangedAgain && Boolean(connection || tokens?.graph);
        if (tokens && exchange && isUntried && !signal?.aborted && isAuthorizationRequired(error)) {
          const wasAlreadyRejected =
            tokens.obo?.access_token != null &&
            connection?.isOboTokenRejected?.(tokens.obo.access_token) === true;
          if (tokens.obo?.access_token) {
            connection?.markOboTokenRejected?.(tokens.obo.access_token);
          }
          hasExchangedAgain = true;
          if (wasAlreadyRejected) {
            const cached = await exchange.getTokens(false);
            if (
              isReplaced(tokens, cached) &&
              !connection?.isOboTokenRejected?.(cached.obo?.access_token)
            ) {
              tokens = cached;
              continue;
            }
          }
          const next = await exchange.getTokens(true);
          connection?.clearOboTokenRejected?.(next.obo?.access_token);
          if (isReplaced(tokens, next)) {
            tokens = next;
            continue;
          }
        }
        throw error;
      } finally {
        await release();
      }
    }
  }

  private getAppBindingSubject(
    serverName: string,
    userId: string,
    tenantId: unknown,
    connectionTarget: t.MCPConnectionTarget,
    connection: MCPConnection,
  ): MCPAppBindingSubject {
    return {
      serverName,
      userId,
      tenantId: typeof tenantId === 'string' ? tenantId : null,
      connectionTarget,
      runtimeTarget: connection.getMCPAppRuntimeTarget(),
    };
  }

  private assertAppServerBinding(
    context: MCPAppOperationContext,
    connection: MCPConnection,
    currentRuntimeTarget: MCPAppRuntimeTarget,
  ): void {
    const currentSubject = this.getAppBindingSubject(
      context.serverName,
      context.user.id,
      context.user.tenantId,
      context.connectionTarget,
      connection,
    );
    const currentTargetMatches = this.appBindingCodec?.verify(context.serverBinding, {
      ...currentSubject,
      runtimeTarget: currentRuntimeTarget,
    });
    const connectionMatches = this.appBindingCodec?.verify(context.serverBinding, currentSubject);
    if (!currentTargetMatches || !connectionMatches) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `MCP App binding for server "${context.serverName}" is no longer valid.`,
      );
    }
  }

  async validateAppBinding(context: MCPAppValidationContext): Promise<{ valid: true }> {
    context.signal?.throwIfAborted();
    const config = this.getAppServerConfig(context);
    const currentOptions = processMCPEnv({
      user: context.user,
      dbSourced: isUserSourced(config),
      options: config,
      customUserVars: context.customUserVars,
    });
    const valid = this.appBindingCodec?.verify(context.serverBinding, {
      serverName: context.serverName,
      userId: context.user.id,
      tenantId: typeof context.user.tenantId === 'string' ? context.user.tenantId : null,
      connectionTarget: context.connectionTarget,
      runtimeTarget: projectMCPAppRuntimeTarget(currentOptions),
    });
    if (!valid) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `MCP App binding for server "${context.serverName}" is no longer valid.`,
      );
    }
    context.signal?.throwIfAborted();
    return { valid: true };
  }

  /**
   * Someone with the server itself may use all of it from an App. Someone who only has an agent gets
   * what that agent gives them, so their binding must carry the scope of an agent that still conveys
   * the server to them.
   */
  private getAppScope(context: MCPAppOperationContext): MCPAppScopeCheck | undefined {
    const { consumeOnly, conveyedBy } = context.connectionTarget.serverConfig;
    if (!consumeOnly) {
      return undefined;
    }
    const scope = this.appBindingCodec?.readScope(context.serverBinding);
    if (!scope || !conveyedBy?.some((agentId) => scope.isAgent(agentId))) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `MCP App on server "${context.serverName}" is not available through this agent. Run the tool again to reopen it.`,
      );
    }
    return scope;
  }

  /** Where the App was opened, for the rules about the tools that it calls. */
  getAppOrigin({ serverBinding, user }: MCPAppOperationContext): MCPAppOrigin | undefined {
    return this.appBindingCodec?.readOrigin(serverBinding, user.id);
  }

  async readResource({
    uri,
    ...context
  }: MCPAppOperationContext & {
    uri: string;
  }): Promise<unknown> {
    // The authenticated server remains the authority for its opaque resource URI. LibreChat does
    // not try to invert URI templates or infer a broader client-side authorization namespace.
    return this.runAppOperation(context, (connection, options) => {
      const scope = this.getAppScope(context);
      if (scope && !scope.isResource(uri)) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          `Resource is not available to this App on server "${context.serverName}".`,
        );
      }
      return connection.request({ method: 'resources/read', params: { uri } }, options);
    });
  }

  async listResources({
    cursor,
    ...context
  }: MCPAppOperationContext & {
    cursor?: string;
  }): Promise<unknown> {
    return this.runAppOperation(context, async (connection, options) => {
      const scope = this.getAppScope(context);
      const result = await connection.request(
        { method: 'resources/list', params: cursor != null ? { cursor } : {} },
        options,
      );
      if (!scope) {
        return result;
      }
      return { ...result, resources: result.resources.filter(({ uri }) => scope.isResource(uri)) };
    });
  }

  async listResourceTemplates({
    cursor,
    ...context
  }: MCPAppOperationContext & {
    cursor?: string;
  }): Promise<unknown> {
    return this.runAppOperation(context, async (connection, options) => {
      /** A template addresses resources beyond the App's own, which a scoped App cannot read. */
      if (this.getAppScope(context)) {
        return { resourceTemplates: [] };
      }
      return connection.request(
        { method: 'resources/templates/list', params: cursor != null ? { cursor } : {} },
        options,
      );
    });
  }

  /**
   * The agent's own tools, and the App-only tools the server declares for the same App. An agent
   * cannot select the latter, so they follow the tool that opened the App.
   */
  private isScopedAppTool(
    scope: MCPAppScopeCheck,
    serverName: string,
    toolName: string,
    cacheKey: string,
  ): boolean {
    const uri = this.resourceUriCache.get(cacheKey)?.get(toolName)?.uri;
    if (uri && scope.isResource(uri) && this.appOnlyToolCache.get(cacheKey)?.has(toolName)) {
      return true;
    }
    return isToolInAppScope({
      scope,
      serverName,
      toolName,
      catalog: this.knownToolNamesCache.get(cacheKey) ?? [],
    });
  }

  /** The server as LibreChat has resolved it for this person, before anything connects to it. */
  private getDirectSubject(
    { serverName, user, connectionTarget, customUserVars }: MCPDirectTarget,
    config: t.ParsedServerConfig,
  ): MCPAppBindingSubject {
    const options = processMCPEnv({
      user,
      dbSourced: isUserSourced(config),
      options: config,
      customUserVars,
    });
    return {
      serverName,
      userId: user.id,
      tenantId: typeof user.tenantId === 'string' ? user.tenantId : null,
      connectionTarget,
      runtimeTarget: projectMCPAppRuntimeTarget(options),
    };
  }

  /**
   * Whether a page may use this server for the person at all: they have it themselves, and it needs
   * nothing that only a chat request can give. One that is given a token made from the company
   * sign-in has to be the deployment's.
   */
  isDirectServer({ serverConfig }: t.MCPConnectionTarget): boolean {
    return (
      !serverConfig.consumeOnly &&
      !requiresEphemeralUserConnection(serverConfig) &&
      getExchangedScopes(serverConfig) !== 'refused'
    );
  }

  /** What a person's consent remembers the server by. Undefined without a key to make it with. */
  identifyServer(target: MCPDirectTarget): readonly string[] | undefined {
    const { serverConfig } = target.connectionTarget;
    const ids = this.appBindingCodec?.identify(this.getDirectSubject(target, serverConfig));
    const scopes = getExchangedScopes(serverConfig);
    /** These are not in the configuration of the server. */
    const graph = scopes === 'refused' ? undefined : scopes?.graph;
    return graph ? ids?.map((id) => JSON.stringify([id, graph])) : ids;
  }

  private getExchange({
    serverName,
    user,
    signal,
    connectionTarget,
    ...context
  }: MCPDirectContext): AppOperationOptions['exchange'] {
    const { serverConfig } = connectionTarget;
    const scopes = getExchangedScopes(serverConfig);
    if (!scopes) {
      return undefined;
    }
    const { oboTokenResolver, oboTrustChecker, upstreamTokenProvider } = context;
    if (scopes === 'refused' || !oboTokenResolver) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `[MCP][User: ${user.id}][${serverName}] Server is not available to pages.`,
      );
    }
    const identityContext = createAuthIdentityContext({ user, requestUser: user });
    return {
      connect: { oboTokenResolver, oboTrustChecker, oboIdentityContext: identityContext },
      getTokens: (forceRefresh) =>
        exchangeAll(scopes, {
          user,
          signal,
          serverName,
          forceRefresh,
          identityContext,
          upstreamTokenProvider,
          server: serverConfig,
          resolver: oboTokenResolver,
          trustChecker: oboTrustChecker,
        }),
    };
  }

  /**
   * Holds a connection to a server that LibreChat has resolved for this person, for a caller that
   * decides itself which tools it may use. Uses the connection of the person's chats. Nobody is
   * asked to sign in: that ends with {@link OAuthPromptUnattendedError}.
   */
  async withServer<TResult>(
    context: MCPDirectContext,
    operation: (server: MCPDirectServer) => Promise<TResult>,
  ): Promise<TResult> {
    const { serverName, connectionTarget, user } = context;
    const { serverConfig } = connectionTarget;
    if (!this.isDirectServer(connectionTarget) || !this.appBindingCodec) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `[MCP][User: ${user.id}][${serverName}] Server is not available to pages.`,
      );
    }
    const { signal, oauthStart } = guardUnattendedOAuth(context.signal);
    const serverBinding = this.appBindingCodec.create(this.getDirectSubject(context, serverConfig));
    return this.runAppOperation(
      { ...context, serverBinding, signal },
      async (connection, options, prepare) => {
        const cacheKey = this.cacheScope(serverName, connection, user.id);
        if (!this.isToolCacheFresh(cacheKey, connection)) {
          prepare();
          await this.populateToolCaches(connection, cacheKey, options.signal);
        }
        const entry = this.toolHintsCache.get(cacheKey);
        if (!entry || !this.isToolCacheFresh(cacheKey, connection)) {
          throw new McpError(
            ErrorCode.InternalError,
            `[MCP][User: ${user.id}][${serverName}] The tool list is not available.`,
          );
        }
        const findTool: MCPDirectServer['findTool'] = (name) => {
          const hints = entry.hints.get(name);
          const isOffered =
            isToolAllowed(name, connection.toolFilter) &&
            isToolAllowed(name, serverConfig.toolFilter) &&
            !this.appHiddenToolCache.get(cacheKey)?.has(name);
          return hints && isOffered ? { hints, isServerSilent: entry.isServerSilent } : null;
        };
        const listTools = () => [...entry.hints.keys()];
        const callTool: MCPDirectServer['callTool'] = async (name, args) => {
          if (!findTool(name)) {
            throw new McpError(
              ErrorCode.InvalidRequest,
              `[MCP][User: ${user.id}][${serverName}] The tool is not available to pages.`,
            );
          }
          return observeToolCall(context.turnUsage, serverName, serverConfig, signal, () => {
            prepare();
            return connection.request(
              { method: 'tools/call', params: { name, arguments: args } },
              { ...options, ...RESET_ON_PROGRESS },
            );
          });
        };
        return operation({ listTools, findTool, callTool });
      },
      {
        config: applyRequestHeaders(serverConfig),
        capabilityProfile: STANDARD_MCP_CAPABILITY_PROFILE,
        exchange: this.getExchange({ ...context, signal }),
        oauthStart,
      },
    );
  }

  /**
   * Proxies a tool call from an MCP App iframe to the MCP server.
   * Unlike callTool, this is a lightweight proxy without provider formatting.
   */
  async appToolCall({
    serverName,
    toolName,
    toolArguments,
    confirmTool,
    ...context
  }: MCPAppOperationContext & {
    toolName: string;
    toolArguments: Record<string, unknown>;
    confirmTool?: ConfirmAppTool;
  }): Promise<unknown> {
    const userId = context.user.id;
    const logPrefix = `[MCP][User: ${userId}][${serverName}]`;
    return this.runAppOperation({ serverName, ...context }, async (connection, options) => {
      const scope = this.getAppScope({ serverName, ...context });
      const cacheKey = this.cacheScope(serverName, connection, userId);
      if (!this.isToolCacheFresh(cacheKey, connection)) {
        await this.populateToolCaches(connection, cacheKey, options.signal);
      }
      if (!this.isToolCacheFresh(cacheKey, connection)) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          `${logPrefix} Tool catalog for server "${serverName}" is not currently available.`,
        );
      }
      if (
        !this.knownToolNamesCache.get(cacheKey)?.has(toolName) ||
        !isToolAllowed(toolName, connection.toolFilter) ||
        !isToolAllowed(toolName, context.connectionTarget.serverConfig.toolFilter)
      ) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          `${logPrefix} Tool "${toolName}" is not available on server "${serverName}".`,
        );
      }
      if (this.appHiddenToolCache.get(cacheKey)?.has(toolName)) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          `${logPrefix} Tool "${toolName}" is not available to apps (visibility excludes "app").`,
        );
      }
      if (scope && !this.isScopedAppTool(scope, serverName, toolName, cacheKey)) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          `${logPrefix} Tool "${toolName}" is not one of this agent's tools on server "${serverName}".`,
        );
      }
      await confirmTool?.([...(this.knownToolNamesCache.get(cacheKey) ?? [])]);
      return observeToolCall(
        context.turnUsage,
        serverName,
        context.connectionTarget.serverConfig,
        context.signal,
        () =>
          connection.request(
            {
              method: 'tools/call',
              params: { name: toolName, arguments: toolArguments },
            },
            { ...options, ...RESET_ON_PROGRESS },
          ),
      );
    });
  }
}
