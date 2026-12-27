const express = require('express');
const { PermissionBits } = require('librechat-data-provider');
const { createAgentSecretHandlers, createOwnAgentSecretHandlers } = require('@librechat/api');
const {
  configMiddleware,
  strictConfigMiddleware,
  canAccessAgentResource,
} = require('~/server/middleware');
const { findAccessibleResources } = require('~/server/services/PermissionService');
const db = require('~/models');

const editors = express.Router({ mergeParams: true });
const handlers = createAgentSecretHandlers({ db, recordAuditEntry: db.recordAuditEntry });
editors.use(canAccessAgentResource({ requiredPermission: PermissionBits.EDIT }));
editors.get('/', configMiddleware, handlers.list);
editors.post('/', strictConfigMiddleware, handlers.create);
editors.put('/:name', strictConfigMiddleware, handlers.update);
editors.delete('/:name', configMiddleware, handlers.remove);

/** What a person saved for themselves. Removing it takes no right to the agent, which may be gone. */
const mine = express.Router();
const own = createOwnAgentSecretHandlers({ db, findAccessibleResources });
const canRun = canAccessAgentResource({ requiredPermission: PermissionBits.VIEW });
mine.get('/', configMiddleware, own.listAll);
mine.get('/:id', canRun, configMiddleware, own.forAgent);
mine.put('/:id/:name', canRun, strictConfigMiddleware, own.save);
mine.delete('/:id/:name', configMiddleware, own.remove);

module.exports = { editors, mine };
