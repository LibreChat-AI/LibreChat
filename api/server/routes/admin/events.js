const express = require('express');
const { isAuditFailClosed, createAdminDeadLetterHandlers } = require('@librechat/api');
const { requireCapability } = require('~/server/middleware/roles/capabilities');
const { agentTriggerDeadLetters } = require('~/server/services/Agents/triggers');
const { SystemCapabilities } = require('@librechat/data-schemas');
const connections = require('~/server/services/Events/connections');
const { requireJwtAuth } = require('~/server/middleware');
const db = require('~/models');

const router = express.Router();

const requireAdminAccess = requireCapability(SystemCapabilities.ACCESS_ADMIN);
const requireReadEvents = requireCapability(SystemCapabilities.READ_EVENTS);
const requireManageEvents = requireCapability(SystemCapabilities.MANAGE_EVENTS);

const handlers = createAdminDeadLetterHandlers({
  letters: agentTriggerDeadLetters,
  recordAuditEntry: db.recordAuditEntry,
  auditFailClosed: isAuditFailClosed(),
});

router.use(requireJwtAuth, requireAdminAccess);

router.get('/dead', requireReadEvents, handlers.list);
router.post('/dead/:id/requeue', requireManageEvents, handlers.requeue);
router.delete('/dead/:id', requireManageEvents, handlers.dismiss);

router.get('/connections', requireReadEvents, connections.list);
router.post('/connections/install', requireManageEvents, connections.install);
router.post('/connections', requireManageEvents, connections.bind);
router.patch('/connections/:id', requireManageEvents, connections.mark);
router.delete('/connections/:id', requireManageEvents, connections.remove);

module.exports = router;
