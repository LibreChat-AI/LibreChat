const { createOwnAccessCheck } = require('@librechat/api');
const { findAccessibleResources } = require('~/server/services/PermissionService');
const { loadAuthValues } = require('~/server/services/Tools/credentials');
const { manifestToolMap } = require('~/app/clients/tools/manifest');
const { getAppConfig } = require('./Config');
const { policy } = require('./ChannelAuthority');
const db = require('~/models');

module.exports = createOwnAccessCheck({
  getUser: (id) => db.findUser({ _id: id }),
  getConfig: policy.runConfig,
  // Loaded on first use, so that loading the channel routes does not load the MCP and model services.
  getServers: (user) => require('./MCP').resolveAllMcpConfigs(user.id, user),
  getModelsConfig: (user) =>
    require('~/server/controllers/ModelController').getModelsConfig({ user }),
  getActions: db.getActions,
  findToolSecrets: db.findToolSecrets,
  getRoleByName: db.getRoleByName,
  getToolFields: (tool) => manifestToolMap[tool]?.authConfig?.map((auth) => auth.authField) ?? [],
  loadAuthValues,
  findAccessibleResources,
  getAgentGraphNodes: db.getAgentGraphNodes,
  resolveAgentGraphAccess: db.resolveAgentGraphAccess,
  getAppConfig,
  getConversationWorkspaces: async (userId, conversationId) =>
    (await db.readAdmittedConvoCodeEnvironmentDecision(userId, conversationId))?.codeWorkspaces,
});
