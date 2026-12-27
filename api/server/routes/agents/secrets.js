const express = require('express');
const { PermissionBits } = require('librechat-data-provider');
const {
  createServerKeyReader,
  createServerToolLister,
  createAgentSecretHandlers,
} = require('@librechat/api');
const {
  configMiddleware,
  strictConfigMiddleware,
  canAccessAgentResource,
} = require('~/server/middleware');
const { resolveAllMcpConfigs, userCanUseMCPServers } = require('~/server/services/MCP');
const { getMCPServerTools } = require('~/server/services/Config/mcp');
const { readinessDeps } = require('~/server/services/Schedules/mcp');
const { manifestToolMap } = require('~/app/clients/tools/manifest');
const db = require('~/models');

const router = express.Router({ mergeParams: true });
const handlers = createAgentSecretHandlers({
  db,
  env: process.env,
  manifest: manifestToolMap,
  mcp: {
    canUse: (req) => userCanUseMCPServers(req.user, req),
    resolve: resolveAllMcpConfigs,
    readKey: createServerKeyReader(db),
    listTools: createServerToolLister({ ...readinessDeps, getCachedTools: getMCPServerTools }),
  },
  recordAuditEntry: db.recordAuditEntry,
});

router.use(
  canAccessAgentResource({ requiredPermission: PermissionBits.EDIT, resourceIdParam: 'id' }),
);
router.get('/', configMiddleware, handlers.list);
router.put('/:slot', strictConfigMiddleware, handlers.save);
router.delete('/:slot', configMiddleware, handlers.remove);

module.exports = router;
