const fs = require('fs');
const path = require('path');
const { logger } = require('@librechat/data-schemas');
const { checkTool, createMCPAppsController } = require('@librechat/api');
const { resolveMCPAppCspLimits } = require('librechat-data-provider');
const { getMCPManager, getMCPServersRegistry } = require('~/config');
const mcpSession = require('~/server/services/MCPSession');
const { getAppConfig } = require('~/server/services/Config');
const { recordItemUsage, findPluginAuthsByKeys } = require('~/models');

module.exports = createMCPAppsController({
  ...mcpSession,
  logger,
  recordItemUsage,
  usageKey: process.env.CREDS_KEY,
  sandboxPath: path.resolve(__dirname, '../../../client/public/mcp-sandbox.html'),
  sandboxFrameAncestors: process.env.MCP_SANDBOX_FRAME_ANCESTORS,
  readSandboxFile: fs.readFileSync,
  getOperationBudget: () => getMCPManager().appOperationBudget,
  getAppConfig: (req) =>
    getAppConfig({
      role: req.user?.role,
      userId: req.user?.id,
      tenantId: req.user?.tenantId,
      failClosed: true,
    }),
  checkTool: ({ user, config }, call, signal) => checkTool({ user, config }, call, signal),
  getSandboxCspLimits: async () => {
    const appConfig = await getAppConfig({ baseOnly: true, failClosed: true });
    return resolveMCPAppCspLimits(appConfig?.mcpAppSandbox);
  },
  resolveCachedAppServerConfig: (args) =>
    getMCPServersRegistry().resolveCachedAppServerConfig(args),
  findPluginAuthsByKeys,
});
