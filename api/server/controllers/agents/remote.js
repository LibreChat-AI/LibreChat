const { createRemoteAgentPorts } = require('@librechat/api');
const {
  createToolEndCallback,
  buildSummarizationHandlers,
  createResponsesToolEndCallback,
} = require('~/server/controllers/agents/callbacks');
const {
  getSkillToolDeps,
  enrichLoadedToolsWithAgentContext,
} = require('~/server/services/Endpoints/agents/skillDeps');
const { createProvisionFilesCallback } = require('~/server/services/Files/provisionCallback');
const { loadAgentTools, loadToolsForExecution } = require('~/server/services/ToolService');
const { getEndpointModelsConfig } = require('~/server/controllers/ModelController');
const { resolveConfigServers } = require('~/server/services/MCP');
const balance = require('~/server/services/Agents/balance');
const keyRuns = require('~/server/services/Agents/keyRuns');
const db = require('~/models');

/** What runs of the remote agent API use of this app, bound to one request at a time. */
module.exports = createRemoteAgentPorts({
  db,
  keyRuns,
  balance,
  prepareGrant: (input) => require('~/server/services/ApiKeys/grants').prepare(input),
  canCreateSkill: (params) => getSkillToolDeps().canCreateSkill(params),
  getEndpointModels: getEndpointModelsConfig,
  getConfigServers: resolveConfigServers,
  loadToolDefinitions: loadAgentTools,
  loadTools: loadToolsForExecution,
  enrichTools: enrichLoadedToolsWithAgentContext,
  provisionFiles: createProvisionFilesCallback,
  toolEnd: createToolEndCallback,
  streamToolEnd: createResponsesToolEndCallback,
  summarization: buildSummarizationHandlers,
});
