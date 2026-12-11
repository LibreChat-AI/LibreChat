const { ResourceType, FileSources } = require('librechat-data-provider');
const { logger } = require('@librechat/data-schemas');
const { filterFilesByAgentAccess } = require('~/server/services/Files/permissions');
const db = require('~/models');
const {
  getRemoteRunKeyId,
  holdResponseWorkerGrantContext,
  narrowGrantedTools,
  resolveToolRoleGrants,
  createRemoteAgentFileServices,
  createRemoteSdkFileTurn,
  isGranted,
  isTemporaryTurn,
} = require('@librechat/api');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { getEndpointModelsConfig } = require('~/server/controllers/ModelController');
const { loadAgentTools, loadToolsForExecution } = require('~/server/services/ToolService');
const {
  createToolEndCallback,
  createResponsesToolEndCallback,
  buildSummarizationHandlers,
} = require('~/server/controllers/agents/callbacks');
const { createProvisionFilesCallback } = require('~/server/services/Files/provisionCallback');
const {
  getSkillToolDeps,
  enrichLoadedToolsWithAgentContext,
} = require('~/server/services/Endpoints/agents/skillDeps');
const { resolveConfigServers } = require('~/server/services/MCP');

/** Bind authenticated deployment services at HTTP ingress.
 * @returns {import('@librechat/api').RemoteAgentServices}
 */
function createRemoteAgentHttpServices(req, res) {
  const openFile = (source, path, signal) =>
    getStrategyFunctions(source).getDownloadStream(req, path, signal ? { signal } : undefined);
  return {
    release: holdResponseWorkerGrantContext(req),
    prepareSdkFileTurn: (agent, principal) =>
      createRemoteSdkFileTurn({
        agent,
        endpoint: req.config?.endpoints?.agents,
        host: req.app?.locals?.sdkFileHost,
        user: req.user,
        filters: req.config?.filters,
        openFile,
        getStorageKey: (file) =>
          getStrategyFunctions(file.source ?? FileSources.local).getStorageKey?.(file),
        loadFiles: (ids) => db.getRunFileCandidates(ids, principal.tenantId, { storageOnly: true }),
        filterFiles: (params) =>
          filterFilesByAgentAccess({ ...params, resourceType: ResourceType.REMOTE_AGENT }),
        audit: (event) => logger.warn('[agents:sdk-files]', event),
      }),
    user: req.user,
    appConfig: req.config,
    keyId: getRemoteRunKeyId(req),
    sdkModelHost: req.app?.locals?.sdkModelHost,
    conversationCreatedAt: req.conversationCreatedAt,
    resolvedConversation: req.resolvedConversation,
    chatProjectContext: req.chatProjectContext,
    publishAdmitted(runtime, conversation) {
      req.turnStartedAt = runtime.turnStartedAt;
      req.resolvedConversation = conversation;
      if (runtime.chatProjectContext !== undefined)
        req.chatProjectContext = runtime.chatProjectContext;
    },
    publishWorkspaceInheritance: (inheritance) => {
      req.codeWorkspaceInheritance = inheritance;
    },
    persistenceContext: () => ({
      user: req.user,
      config: req.config,
      body: req.body,
      conversationCreatedAt: req.conversationCreatedAt,
      observedHistory: req.observedHistory,
      ...(Object.hasOwn(req, 'resolvedConversation') && {
        resolvedConversation: req.resolvedConversation,
      }),
      _agentEventBindingRetention: req._agentEventBindingRetention,
      _eventChatProject: req._eventChatProject,
      _agentEventBindingParentConversationId: req._agentEventBindingParentConversationId,
    }),
    getEndpointModels: (endpoint) => getEndpointModelsConfig(req, endpoint),
    prepareGrant: (options) =>
      require('~/server/services/ApiKeys/grants').prepare({ ...options, req, res }),
    narrowTools: (agentId, names) => narrowGrantedTools(req, agentId, names),
    resolveToolRoleGrants: (getRoleByName) => resolveToolRoleGrants({ req, getRoleByName }),
    canCreateSkill: () => getSkillToolDeps().canCreateSkill({ req }),
    isGranted: () => isGranted(req),
    isTemporary: () => isTemporaryTurn(req),
    loadToolDefinitions: (options) => loadAgentTools({ ...options, req, res }),
    loadToolsForExecution: (options) => loadToolsForExecution({ ...options, req, res }),
    enrichTools: (options) => enrichLoadedToolsWithAgentContext({ ...options, req }),
    provisionFiles: (options) => createProvisionFilesCallback({ ...options, req }),
    toolEnd: (options) => createToolEndCallback({ ...options, req, res }),
    responseToolEnd: (options) => createResponsesToolEndCallback({ ...options, req, res }),
    summarizationHandlers: (isStreaming) => buildSummarizationHandlers({ isStreaming, res }),
    getConfigServers: () => resolveConfigServers(req),
    ...createRemoteAgentFileServices(req.config, openFile),
  };
}

module.exports = { createRemoteAgentHttpServices };
