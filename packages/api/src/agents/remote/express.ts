import { logger } from '@librechat/data-schemas';
import { hasActivePiiPatterns, ResourceType } from 'librechat-data-provider';
import type { FileMethods, UserTextKeyMethods } from '@librechat/data-schemas';
import type { Agent } from 'librechat-data-provider';
import type { Response } from 'express';
import type {
  RemoteRunDb,
  RunFileInputs,
  RemoteRunFiles,
  RemoteAgentDeps,
  RemoteAgentHost,
  RemoteChatOutput,
  RemoteAgentServices,
  RemoteToolEndOptions,
  RemoteResponsesOutput,
  RemoteToolExecutionParams,
  RemoteToolDefinitionsParams,
} from './ports';
import type { ChatCompletionRunEnvelope, ResponsesRunEnvelope } from '../envelope';
import type { ResolveToolRoleGrantsParams } from '~/tools/rolePermissions';
import type { GeneratedFileQueueDeps } from '~/files/provision/callback';
import type { PrimeInvokedSkillsForProfilesDeps } from '../skillFiles';
import type { ChannelMessageReader } from '../responses/person';
import type { ApiKeyAuthRequest } from '~/apiKeys/middleware';
import type { AgentKeyMCPGrantHost } from '~/apiKeys/grants';
import type { ResponseTitleHost } from '../responses/title';
import type { MCPAccessSource } from '~/mcp/instructions';
import type { RunContextDb } from '../turnContext/run';
import type { ServerRequest } from '~/types/http';
import type { AgentRunBalance } from '../balance';
import type { RemoteMemoryDb } from './memories';
import type { KeyRunRecorder } from '../keyRuns';
import type { MCPStrictDeps } from './mcp';
import { createResponseExecutionRuntime, retireWorkerResponse } from '../responses/runtime';
import { toAttachmentData, writeAttachmentEvent, writeDone } from '../responses/handlers';
import { createChatCompletionOutput, handleChatStorageError } from '../openai/output';
import { createSkillFilePrimer, primeInvokedSkillsForProfiles } from '../skillFiles';
import { resolveStreamKeepaliveMs, startSseKeepalive } from '~/stream/keepalive';
import { hasModelBoundContentProtection } from '~/middleware/modelBoundContent';
import { discoverRemoteHandoffs, resolveRemoteSubagents } from './discovery';
import { hasChannelName, readChannelMessage } from '../responses/person';
import { GenerationJobManager } from '~/stream/GenerationJobManager';
import { createOwnerTextFactory, readUsageKey } from '../host/keys';
import { createRemoteSdkFileTurn } from '../remoteSdk/attachments';
import { sendResponsesErrorResponse } from '../responses/service';
import { isContentFilterError } from '~/middleware/contentFilter';
import { getReasoningCapabilities } from '~/endpoints/reasoning';
import { resolveToolRoleGrants } from '~/tools/rolePermissions';
import { resolveRequestTenantId } from '~/middleware/tenant';
import { createMarketplaceAwareAgentLoader } from '../load';
import { isTemporaryTurn } from '~/conversations/retention';
import { loadChatEndpointConfig } from '~/endpoints/config';
import { prepareResponseTitle } from '../responses/title';
import { buildAgentScopedContext } from '../attachments';
import { withRefusedMCP } from '../authority/readiness';
import { createErrorResponse } from '../openai/service';
import { checkMCPLoad, resolveMCPStrict } from './mcp';
import { resolveCallerParameters } from './parameters';
import { getSafeErrorCode } from '../failures/remote';
import { getPluginHookSource } from '../hooks/source';
import { maybePrewarmCodeSandbox } from '../prewarm';
import { getRemoteRunKeyId } from '~/apiKeys/grants';
import { openRunContext } from '../turnContext/run';
import { isGranted } from '../authority/execution';
import { getAgentErrorMetadata } from '../errors';
import { hasEntityEmbeddings } from '~/files/rag';
import { createRemoteRunFileTurn } from './files';
import { openRemoteMemories } from './memories';
import { setupStreamingResponse } from '../sse';
import { writeSSE } from '../openai/handlers';
import { forbidRepeat } from '../repeat';

/** A request that has passed the remote agent API's authentication. */
export type RemoteRequest = ApiKeyAuthRequest &
  ServerRequest & { user: NonNullable<ApiKeyAuthRequest['user']> };

interface Http {
  req: RemoteRequest;
  res: Response;
}

type AgentLookup = (filter: { id: string }) => Promise<Agent | null | undefined>;

/** The initializer's reads that are functions of the app rather than of its database. */
type AppInitialization = Pick<
  RemoteAgentDeps['initializerDb'],
  | 'checkSessionsAlive'
  | 'loadCodeApiKey'
  | 'getAccessibleMcpServerNames'
  | 'getAccessibleMCPServers'
  | 'addAgentPlugins'
>;

type FileAccessFilter = NonNullable<RemoteAgentDeps['initializerDb']['filterFilesByAgentAccess']>;
type FileAccessParams = Parameters<FileAccessFilter>[0];

/** The app's own functions behind a run, which know neither the run nor its request. */
type AppDeps = Omit<RemoteAgentDeps, 'db' | 'initializerDb' | 'getAgent' | 'getVersionedAgent'>;

type ResponseRuntimeOptions = Parameters<typeof createResponseExecutionRuntime>[2];

/** What a Responses run's continuation and tool approvals read and write. */
type ResponseRuntimeStorage = NonNullable<ResponseRuntimeOptions['toolApprovalStorage']> &
  Pick<ResponseRuntimeOptions, 'getRemoteAgentNames'> &
  Required<Pick<ResponseRuntimeOptions, 'getMessage' | 'addConvoToolApprovalAllows'>>;

/** How the skills of earlier turns and their files are read. */
type SkillPrimeDeps = Pick<
  PrimeInvokedSkillsForProfilesDeps,
  | 'checkSkillUse'
  | 'getSkillByName'
  | 'listSkillFiles'
  | 'getSessionInfo'
  | 'checkIfActive'
  | 'getStrategyFunctions'
  | 'uploadRegistry'
  | 'batchUploadCodeEnvFiles'
  | 'updateSkillFileCodeEnvIds'
>;

/** The app's own functions behind a run. Those bound to a run get the request it came from. */
export interface RemoteAgentWiring extends AppDeps, AppInitialization {
  db: {
    getAgent: AgentLookup;
    getAgentWithVersionCount: AgentLookup;
    getRoleByName: ResolveToolRoleGrantsParams['getRoleByName'];
    getRunFileCandidates: FileMethods['getRunFileCandidates'];
  } & UserTextKeyMethods &
    RemoteRunDb &
    RemoteMemoryDb &
    ChannelMessageReader &
    RunContextDb &
    Omit<
      RemoteAgentDeps['initializerDb'],
      keyof AppInitialization | 'filterFilesByAgentAccess' | 'hasEntityEmbeddings'
    > &
    MCPStrictDeps &
    Parameters<typeof createChatCompletionOutput>[0]['storage'] &
    ResponseRuntimeStorage;
  filterFilesByAgentAccess(
    params: FileAccessParams & { resourceType: ResourceType },
  ): ReturnType<FileAccessFilter>;
  /** The proxy that model calls go through. Its host is never told to a caller. */
  proxy?: string;
  /** Titles the conversations that Responses runs start. */
  titles?: ResponseTitleHost;
  keyRuns: Pick<KeyRunRecorder, 'open'>;
  balance: Pick<AgentRunBalance, 'admit' | 'takeDecision'>;
  prepareGrant: AgentKeyMCPGrantHost['prepare'];
  skillLearningDeps?: ResponseRuntimeOptions['skillLearningDeps'];
  previewFollow?: (req: ServerRequest) => ResponseRuntimeOptions['previewFollow'];
  cancelPausedA2A?: ResponseRuntimeOptions['cancelPausedA2A'];
  canCreateSkill(params: Pick<Http, 'req'>): Promise<boolean>;
  getSkillToolDeps(): ReturnType<RemoteAgentDeps['getSkillToolDeps']> & SkillPrimeDeps;
  getKeptCalls: RemoteAgentDeps['getKeptCalls'];
  getEndpointModels(
    req: ServerRequest,
    ...args: Parameters<RemoteAgentServices['getEndpointModels']>
  ): ReturnType<RemoteAgentServices['getEndpointModels']>;
  getEndpointsConfig: Parameters<typeof loadChatEndpointConfig>[2];
  getConfigServers(req: ServerRequest): ReturnType<RemoteAgentServices['getConfigServers']>;
  getMCPRegistry(): MCPAccessSource;
  loadToolDefinitions(
    params: RemoteToolDefinitionsParams & Http,
  ): ReturnType<RemoteAgentServices['loadToolDefinitions']>;
  loadTools(params: RemoteToolExecutionParams & Http): ReturnType<RemoteAgentServices['loadTools']>;
  enrichTools(
    params: Parameters<RemoteAgentServices['enrichTools']>[0] & Pick<Http, 'req'>,
  ): ReturnType<RemoteAgentServices['enrichTools']>;
  provisionFiles(
    params: GeneratedFileQueueDeps & Pick<Http, 'req'>,
  ): ReturnType<RemoteAgentServices['provisionFiles']>;
  createRunFiles(run: RunFileInputs): RemoteRunFiles;
  toolEnd(params: RemoteToolEndOptions & Http): ReturnType<RemoteChatOutput['toolEnd']>;
  attachments(
    params: Pick<RemoteToolEndOptions, 'streamId' | 'jobCreatedAt'> & Pick<Http, 'res'>,
  ): ReturnType<RemoteChatOutput['attachments']>;
  streamToolEnd(
    params: Parameters<RemoteResponsesOutput['streamToolEnd']>[0] & Http,
  ): ReturnType<RemoteResponsesOutput['streamToolEnd']>;
  summarization(
    params: { isStreaming: boolean } & Pick<Http, 'res'>,
  ): ReturnType<RemoteChatOutput['summarization']>;
}

/** This package's functions behind a run, replaceable by a test. */
export interface RemoteAgentHelpers {
  isGranted: typeof isGranted;
  writeSSE: typeof writeSSE;
  writeDone: typeof writeDone;
  createErrorResponse: typeof createErrorResponse;
  isContentFilterError: typeof isContentFilterError;
  resolveToolRoleGrants: typeof resolveToolRoleGrants;
  setupStreamingResponse: typeof setupStreamingResponse;
  buildAgentScopedContext: typeof buildAgentScopedContext;
  discoverRemoteHandoffs: typeof discoverRemoteHandoffs;
  resolveRemoteSubagents: typeof resolveRemoteSubagents;
  sendResponsesErrorResponse: typeof sendResponsesErrorResponse;
  primeInvokedSkillsForProfiles: typeof primeInvokedSkillsForProfiles;
}

export interface RemoteAgentPorts {
  deps: RemoteAgentDeps;
  chat(envelope: ChatCompletionRunEnvelope, http: Http): RemoteAgentHost<RemoteChatOutput>;
  responses(envelope: ResponsesRunEnvelope, http: Http): RemoteAgentHost<RemoteResponsesOutput>;
}

/**
 * Binds one run to the request it came from.
 *
 * Much of a run's state is kept per request object: its key's record and tokens, the strict
 * choice, MCP connections with their grant, role grants, memories. Every function below must
 * therefore get `req` itself. A copy would lose that state without any error.
 */
function bindServices(
  { req, res }: Http,
  wiring: RemoteAgentWiring,
  helpers: RemoteAgentHelpers,
): RemoteAgentServices {
  const { db, titles } = wiring;
  return {
    get user() {
      return req.user;
    },
    get appConfig() {
      return req.config;
    },
    get tenantId() {
      return resolveRequestTenantId(req);
    },
    get keyId() {
      return getRemoteRunKeyId(req);
    },
    get sdkModelHost() {
      return req.app?.locals?.sdkModelHost;
    },
    toolApprovals: db,
    openSdkFiles: (agent) =>
      createRemoteSdkFileTurn({
        agent,
        req,
        host: req.app?.locals?.sdkFileHost,
        loadFiles: (ids) =>
          db.getRunFileCandidates(ids, resolveRequestTenantId(req), { storageOnly: true }),
        filterFiles: (params) =>
          wiring.filterFilesByAgentAccess({ ...params, resourceType: ResourceType.REMOTE_AGENT }),
        getStrategyFunctions: wiring.getStrategyFunctions,
        audit: (event) => logger.warn('[agents:sdk-files]', event),
      }),
    openRunFiles: (agent) =>
      createRemoteRunFileTurn({
        agent,
        req,
        loadFiles: (ids) => db.getRunFileCandidates(ids, resolveRequestTenantId(req)),
        filterFiles: (params) =>
          wiring.filterFilesByAgentAccess({ ...params, resourceType: ResourceType.REMOTE_AGENT }),
        create: wiring.createRunFiles,
      }),
    proxy: wiring.proxy,
    get conversationCreatedAt() {
      return req.conversationCreatedAt;
    },
    get resolvedConversation() {
      return req.resolvedConversation;
    },
    get hasResolvedConversation() {
      return Object.prototype.hasOwnProperty.call(req, 'resolvedConversation');
    },
    get chatProjectContext() {
      return req.chatProjectContext;
    },
    turn: req,
    publish: (facts) => {
      Object.assign(req, facts);
    },
    prepareTitle: (params) => titles && prepareResponseTitle({ ...params, req }, { ...titles, db }),

    openRecord: (run) => wiring.keyRuns.open(req, run),
    balance: {
      admit: (params) => wiring.balance.admit({ ...params, req, res }),
      takeDecision: () => wiring.balance.takeDecision(req),
    },

    prepareGrant: (params) => wiring.prepareGrant({ ...params, req, res }),
    isGranted: () => helpers.isGranted(req),
    isTemporary: () => isTemporaryTurn(req),
    resolveMCPStrict: () => resolveMCPStrict(req, req.config, db),
    checkMCPLoad: () => checkMCPLoad(req),
    resolveToolRoleGrants: () =>
      helpers.resolveToolRoleGrants({ req, getRoleByName: db.getRoleByName }),
    canCreateSkill: () => wiring.canCreateSkill({ req }),
    primeSkills: (params) =>
      helpers.primeInvokedSkillsForProfiles({ ...wiring.getSkillToolDeps(), ...params, req }),
    prewarmCode: (params) => maybePrewarmCodeSandbox({ ...params, req }),
    getEndpointModels: (...args) => wiring.getEndpointModels(req, ...args),
    resolveParameters: (params) =>
      resolveCallerParameters(params, {
        appConfig: req.config,
        loadEndpointConfig: (name) => loadChatEndpointConfig(req, name, wiring.getEndpointsConfig),
        loadReasoningCapabilities: (name) => getReasoningCapabilities(req.config, name),
      }),
    getConfigServers: () => wiring.getConfigServers(req),

    loadToolDefinitions: (params) => wiring.loadToolDefinitions({ ...params, req, res }),
    loadTools: (params) => wiring.loadTools({ ...params, req, res }),
    enrichTools: (params) => wiring.enrichTools({ ...params, req }),
    provisionFiles: (params) => wiring.provisionFiles({ ...params, req }),

    discoverConnectedAgents: (params, deps) =>
      helpers.discoverRemoteHandoffs({ ...params, req, res }, deps),
    resolveSubagents: (params, deps) =>
      helpers.resolveRemoteSubagents(
        { ...params, req, res },
        {
          ...deps,
          primeSkillFiles: createSkillFilePrimer({ ...wiring.getSkillToolDeps(), req }),
        },
      ),
    buildScopedContext: (params) => helpers.buildAgentScopedContext({ ...params, req }),
    openMemories: (params) => openRemoteMemories({ ...params, req }, db),
    openTurnContext: (params) =>
      openRunContext({ ...params, req }, { ...db, getMCPRegistry: wiring.getMCPRegistry }),
    applyContext: (apply, params, deps) => apply({ ...params, req }, deps),
    files: (host) => ({ ...host, req }),
  };
}

/** Opens the event stream, and keeps it open through a proxy while the run has nothing to send. */
function openStream({ req, res }: Http, helpers: RemoteAgentHelpers): void {
  helpers.setupStreamingResponse(res);
  startSseKeepalive(res, resolveStreamKeepaliveMs(req.config?.endpoints?.agents));
}

function bindChatOutput(
  http: Http,
  wiring: RemoteAgentWiring,
  helpers: RemoteAgentHelpers,
): RemoteChatOutput {
  const { req, res } = http;
  const error: RemoteChatOutput['error'] = (
    status,
    message,
    type = 'invalid_request_error',
    code,
    cause,
  ) => {
    res
      .status(status)
      .json(withRefusedMCP(helpers.createErrorResponse(message, type, code ?? null), cause));
  };
  const providerError = (failure: unknown, message: string): void => {
    const { filters, messageFilter } = req.config ?? {};
    const protectionEnabled =
      hasModelBoundContentProtection(filters) || hasActivePiiPatterns(messageFilter?.pii);
    /** A stream that has begun keeps its status, so the failure is an error object in it, which
     *  OpenAI's clients raise as an error of the request. */
    const answer: RemoteChatOutput['error'] = (status, message, type, code, cause) => {
      if (!res.headersSent) return error(status, message, type, code, cause);
      const body = helpers.createErrorResponse(message, type, code ?? null);
      helpers.writeSSE(res, JSON.stringify(withRefusedMCP(body, cause)));
      helpers.writeSSE(res, '[DONE]');
      res.end();
    };
    if (helpers.isContentFilterError(failure)) {
      const { body, statusCode } = failure;
      return answer(statusCode, body.message, 'invalid_request_error', body.error);
    }
    const metadata = getAgentErrorMetadata(failure, protectionEnabled);
    const status = metadata?.status ?? 500;
    const type =
      metadata?.type ?? (status >= 400 && status < 500 ? 'invalid_request_error' : 'server_error');
    answer(status, message, type, getSafeErrorCode(metadata?.code), failure);
  };
  return {
    writer: res,
    connection: {
      isClosed: () => res.destroyed === true && res.writableEnded !== true,
      onClose: (listener) => {
        const abortOnResponseClose = () => {
          if (res.writableEnded === true) return;
          logger.debug('[OpenAI API] Client disconnected, aborting');
          listener();
        };
        res.once('close', abortOnResponseClose);
        return () => res.off('close', abortOnResponseClose);
      },
    },
    beginStream: () => openStream(http, helpers),
    end: () => {
      res.end();
    },
    json: (body) => {
      res.json(body);
    },
    error,
    executionError: (failure, message, spent) => {
      if (spent) forbidRepeat(res);
      handleChatStorageError(failure, res, () => providerError(failure, message));
    },
    toolEnd: (options) => wiring.toolEnd({ ...options, req, res }),
    attachments: (options) => wiring.attachments({ ...options, res }),
    summarization: (isStreaming) => wiring.summarization({ isStreaming, res }),
    createCompletion: (options) =>
      createChatCompletionOutput({
        ...options,
        req,
        writer: res,
        storage: wiring.db,
        keyId: getRemoteRunKeyId(req),
      }),
  };
}

function bindResponsesOutput(
  http: Http,
  wiring: RemoteAgentWiring,
  helpers: RemoteAgentHelpers,
): RemoteResponsesOutput {
  const { req, res } = http;
  const error = (...args: Parameters<RemoteResponsesOutput['error']>): void =>
    helpers.sendResponsesErrorResponse(res, ...args);
  return {
    writer: res,
    beginStream: () => openStream(http, helpers),
    error,
    executionError: (failure, message, spent, fail) => {
      const { filters, messageFilter } = req.config ?? {};
      const protectionEnabled =
        hasModelBoundContentProtection(filters) || hasActivePiiPatterns(messageFilter?.pii);
      if (res.headersSent && fail == null) {
        helpers.writeDone(res);
        res.end();
        return;
      }
      if (spent) forbidRepeat(res);
      if (helpers.isContentFilterError(failure)) {
        const { body, statusCode } = failure;
        if (fail) return fail({ type: 'invalid_request', message: body.message, code: body.error });
        return error(statusCode, body.message, 'invalid_request', body.error);
      }
      const metadata = getAgentErrorMetadata(failure, protectionEnabled);
      const status = metadata?.status ?? 500;
      const type =
        metadata?.type ?? (status >= 400 && status < 500 ? 'invalid_request' : 'server_error');
      const code = getSafeErrorCode(metadata?.code);
      if (fail) return fail({ type, message, code });
      // A run refused for an MCP server it needs names each server's state beside the error.
      if (code === undefined) error(status, message, type);
      else error(status, message, type, code, failure);
    },
    toolEnd: (options) => wiring.toolEnd({ ...options, req, res }),
    attachments: (options) => wiring.attachments({ ...options, res }),
    streamToolEnd: (options) => wiring.streamToolEnd({ ...options, req, res }),
    streamAttachments:
      ({ tracker, runId, conversationId }) =>
      (file) => {
        if (!res.headersSent || res.writableEnded) return;
        writeAttachmentEvent(res, tracker.nextSequence(), toAttachmentData(file), {
          messageId: runId,
          conversationId,
        });
      },
    summarization: (isStreaming) => wiring.summarization({ isStreaming, res }),
    retire: () => retireWorkerResponse(req, GenerationJobManager, wiring.cancelPausedA2A),
    channelMessage: hasChannelName(req) ? () => readChannelMessage(req, wiring.db) : undefined,
    createRuntime: (options) =>
      createResponseExecutionRuntime(req, res, {
        ...options,
        jobs: GenerationJobManager,
        getRemoteAgentNames: wiring.db.getRemoteAgentNames,
        pluginHookSource: getPluginHookSource(),
        getMessage: wiring.db.getMessage,
        toolApprovalStorage: wiring.db,
        addConvoToolApprovalAllows: wiring.db.addConvoToolApprovalAllows,
        skillLearningDeps: wiring.skillLearningDeps,
        previewFollow: wiring.previewFollow?.(req as ServerRequest),
        getAgentApiKeyById: wiring.db.getAgentApiKeyById,
        cancelPausedA2A: wiring.cancelPausedA2A,
      }),
    transport: (stream) =>
      stream ? { type: 'stream', response: res, ...stream } : { type: 'json', response: res },
  };
}

/** Names each read, so that a run cannot reach the plain agent lookup through the database. */
function createDeps(wiring: RemoteAgentWiring): RemoteAgentDeps {
  const { db, filterFilesByAgentAccess } = wiring;
  return {
    getAgent: createMarketplaceAwareAgentLoader(db.getAgent),
    getVersionedAgent: createMarketplaceAwareAgentLoader(db.getAgentWithVersionCount),
    db: {
      getConvo: db.getConvo,
      claimSessionStart: db.claimSessionStart,
      saveStartNotes: db.saveStartNotes,
      findStartNotes: db.findStartNotes,
      getMessages: db.getMessages,
      saveConvo: db.saveConvo,
      saveMessage: db.saveMessage,
      stampConvoLastResponse: db.stampConvoLastResponse,
      getUserById: db.getUserById,
      getRoleByName: db.getRoleByName,
      getOwnedFiles: db.getOwnedFiles,
      getOwnedFileContents: db.getOwnedFileContents,
      getProjectFiles: db.getProjectFiles,
      getChatProjectGrant: db.getChatProjectGrant,
      spendTokens: db.spendTokens,
      spendStructuredTokens: db.spendStructuredTokens,
      getValueKey: db.getValueKey,
      getMultiplier: db.getMultiplier,
      getCacheMultiplier: db.getCacheMultiplier,
      recordItemUsage: db.recordItemUsage,
      addToolRating: db.addToolRating,
      bulkInsertTransactions: db.bulkInsertTransactions,
      updateBalance: db.updateBalance,
      isSubagentOwnerAdmissible: db.isSubagentOwnerAdmissible,
      readAdmittedConvoCodeEnvironmentDecision: db.readAdmittedConvoCodeEnvironmentDecision,
    },
    initializerDb: {
      getProjectFiles: db.getProjectFiles,
      getConvoFiles: db.getConvoFiles,
      getConvoExcludedFiles: db.getConvoExcludedFiles,
      getFiles: db.getFiles,
      filterFilesByAgentAccess: (params) =>
        filterFilesByAgentAccess({ ...params, resourceType: ResourceType.REMOTE_AGENT }),
      getUserKey: db.getUserKey,
      getMessages: db.getMessages,
      getAccessibleMcpServerNames: wiring.getAccessibleMcpServerNames,
      getAccessibleMCPServers: wiring.getAccessibleMCPServers,
      addAgentPlugins: wiring.addAgentPlugins,
      recordFilesUsage: db.recordFilesUsage,
      getUserKeyValues: db.getUserKeyValues,
      getUserCodeFiles: db.getUserCodeFiles,
      getDeferredProvisionFiles: db.getDeferredProvisionFiles,
      checkSessionsAlive: wiring.checkSessionsAlive,
      adoptLegacySearchEmbeddings: db.adoptLegacySearchEmbeddings,
      hasEntityEmbeddings,
      loadCodeApiKey: wiring.loadCodeApiKey,
      getToolFilesByIds: db.getToolFilesByIds,
      getCodeGeneratedFiles: db.getCodeGeneratedFiles,
      getRoleByName: db.getRoleByName,
    },
    getSkillMethods: wiring.getSkillMethods,
    getSkillToolDeps: wiring.getSkillToolDeps,
    getKeptCalls: wiring.getKeptCalls,
    getAppConfig: wiring.getAppConfig,
    buildAgentToolContext: wiring.buildAgentToolContext,
    resolveMemoryAvailability: wiring.resolveMemoryAvailability,
    getLinkedInstructionsResolver: wiring.getLinkedInstructionsResolver,
    getTokenConfigStore: wiring.getTokenConfigStore,
    getOwnerText: createOwnerTextFactory('responses', db),
    getUsageKey: readUsageKey,
    getMCPManager: wiring.getMCPManager,
    agentLogHandler: wiring.agentLogHandler,
    getStrategyFunctions: wiring.getStrategyFunctions,
    contextualizeModelUsage: wiring.contextualizeModelUsage,
    findAccessibleResources: wiring.findAccessibleResources,
    findPluginSkillIds: wiring.findPluginSkillIds,
    findPluginServers: wiring.findPluginServers,
    withDeploymentSkillIds: wiring.withDeploymentSkillIds,
    getEffectivePermissions: wiring.getEffectivePermissions,
  };
}

/** Makes a run's host from an Express request, for both protocols of the remote agent API. */
export function createRemoteAgentPorts(
  wiring: RemoteAgentWiring,
  helpers: RemoteAgentHelpers = {
    isGranted,
    writeSSE,
    writeDone,
    createErrorResponse,
    isContentFilterError,
    resolveToolRoleGrants,
    setupStreamingResponse,
    buildAgentScopedContext,
    discoverRemoteHandoffs,
    resolveRemoteSubagents,
    sendResponsesErrorResponse,
    primeInvokedSkillsForProfiles,
  },
): RemoteAgentPorts {
  /** Helpers that take the request still read its body, which is the validated payload from here. */
  const admit = (http: Http, body: object): RemoteAgentServices => {
    Object.assign(http.req, { body });
    return bindServices(http, wiring, helpers);
  };
  return {
    deps: createDeps(wiring),
    chat: (envelope, http) => ({
      services: admit(http, envelope.payload),
      output: bindChatOutput(http, wiring, helpers),
    }),
    responses: (envelope, http) => ({
      services: admit(http, envelope.payload),
      output: bindResponsesOutput(http, wiring, helpers),
    }),
  };
}
