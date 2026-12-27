const express = require('express');
const { PermissionBits } = require('librechat-data-provider');
const { createAgentSecretHandlers } = require('@librechat/api');
const {
  configMiddleware,
  strictConfigMiddleware,
  canAccessAgentResource,
} = require('~/server/middleware');
const { manifestToolMap } = require('~/app/clients/tools/manifest');
const db = require('~/models');

const router = express.Router({ mergeParams: true });
const handlers = createAgentSecretHandlers({
  db,
  env: process.env,
  manifest: manifestToolMap,
  recordAuditEntry: db.recordAuditEntry,
});

router.use(
  canAccessAgentResource({ requiredPermission: PermissionBits.EDIT, resourceIdParam: 'id' }),
);
router.get('/', configMiddleware, handlers.list);
router.put('/:slot', strictConfigMiddleware, handlers.save);
router.delete('/:slot', configMiddleware, handlers.remove);

module.exports = router;
