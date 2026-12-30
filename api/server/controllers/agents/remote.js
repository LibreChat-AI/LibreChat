const { CacheKeys } = require('librechat-data-provider');
const { createRemoteAgentPorts, cancelPausedA2ATasks } = require('@librechat/api');
const {
  agentLogHandlerObj,
  createToolEndCallback,
  createAttachmentEmitter,
  contextualizeModelUsage,
  buildSummarizationHandlers,
  createResponsesToolEndCallback,
} = require('~/server/controllers/agents/callbacks');
const {
  getSkillLearningDeps,
  getSkillToolDeps,
  getSkillDbMethods,
  buildAgentToolContext,
  findPluginSkillIds,
  findPluginServers,
  addAgentPlugins,
  withDeploymentSkillIds,
  resolveMemoryAvailability,
  enrichLoadedToolsWithAgentContext,
} = require('~/server/services/Endpoints/agents/skillDeps');
const {
  getLinkedInstructionsResolver,
} = require('~/server/services/Endpoints/agents/linkedInstructions');
const {
  findAccessibleResources,
  getEffectivePermissions,
} = require('~/server/services/PermissionService');
const { checkSessionsAlive, loadCodeApiKey } = require('~/server/services/Files/provision');
const {
  resolveConfigServers,
  getAccessibleMcpServerNames,
  getAccessibleMCPServers,
} = require('~/server/services/MCP');
const { createProvisionFilesCallback } = require('~/server/services/Files/provisionCallback');
const { loadAgentTools, loadToolsForExecution } = require('~/server/services/ToolService');
const { getEndpointModelsConfig } = require('~/server/controllers/ModelController');
const { filterFilesByAgentAccess } = require('~/server/services/Files/permissions');
const { titleTasks } = require('~/server/services/Endpoints/agents/titles');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { createRunFileBindings } = require('~/server/services/Files/runFiles');
const balance = require('~/server/services/Agents/balance');
const keyRuns = require('~/server/services/Agents/keyRuns');
const { getAppConfig, getEndpointsConfig } = require('~/server/services/Config');
const { getLogStores } = require('~/cache');
const { getMCPManager, getFlowStateManager, getMCPServersRegistry } = require('~/config');
const db = require('~/models');

/** What runs of the remote agent API use of this app, bound to one request at a time. */
module.exports = createRemoteAgentPorts({
  db,
  proxy: process.env.PROXY,
  titles: { tasks: titleTasks, env: process.env },
  keyRuns,
  balance,
  prepareGrant: (input) => require('~/server/services/ApiKeys/grants').prepare(input),
  canCreateSkill: (params) => getSkillToolDeps().canCreateSkill(params),
  getEndpointModels: getEndpointModelsConfig,
  getEndpointsConfig,
  getConfigServers: resolveConfigServers,
  loadToolDefinitions: loadAgentTools,
  loadTools: loadToolsForExecution,
  enrichTools: enrichLoadedToolsWithAgentContext,
  provisionFiles: createProvisionFilesCallback,
  createRunFiles: createRunFileBindings,
  toolEnd: createToolEndCallback,
  attachments: createAttachmentEmitter,
  streamToolEnd: createResponsesToolEndCallback,
  summarization: buildSummarizationHandlers,
  getAppConfig,
  loadCodeApiKey,
  checkSessionsAlive,
  buildAgentToolContext,
  findPluginSkillIds,
  findPluginServers,
  addAgentPlugins,
  withDeploymentSkillIds,
  findAccessibleResources,
  getEffectivePermissions,
  filterFilesByAgentAccess,
  resolveMemoryAvailability,
  getAccessibleMcpServerNames,
  getAccessibleMCPServers,
  getLinkedInstructionsResolver,
  getSkillToolDeps,
  getKeptCalls: () => getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
  getSkillMethods: getSkillDbMethods,
  skillLearningDeps: getSkillLearningDeps,
  previewFollow: require('~/server/services/Events/preview'),
  getTokenConfigStore: () => getLogStores(CacheKeys.TOKEN_CONFIG),
  getMCPManager,
  getMCPRegistry: getMCPServersRegistry,
  getStrategyFunctions,
  contextualizeModelUsage,
  agentLogHandler: agentLogHandlerObj,
  cancelPausedA2A: cancelPausedA2ATasks,
});
