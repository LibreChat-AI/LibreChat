const express = require('express');
const mongoose = require('mongoose');
const { Permissions, PermissionTypes } = require('librechat-data-provider');
const {
  createWatches,
  createEventLogs,
  createTriggerRuns,
  createConnections,
  SystemCapabilities,
  createSubscriptions,
} = require('@librechat/data-schemas');
const {
  isEnabled,
  isAuditFailClosed,
  generateCheckAccess,
  createSetupHandlers,
  createWatchHandlers,
  createSubscriptionHandlers,
  createAdminDeadLetterHandlers,
} = require('@librechat/api');
const { resolveAgentFireAccess } = require('~/server/services/Schedules/access');
const { requireCapability, hasCapability } = require('~/server/middleware/roles/capabilities');
const {
  agentTriggerDeadLetters,
  enqueueAgentTrigger,
} = require('~/server/services/Agents/triggers');
const connections = require('~/server/services/Events/connections');
const sources = require('~/server/services/Events/sources');
const tokens = require('~/server/services/Events/tokens');
const { requireJwtAuth, messageIpLimiter } = require('~/server/middleware');
const { getAppConfig } = require('~/server/services/Config/app');
const {
  getRoleByName,
  getChatProjectGrant,
  recordAuditEntry,
  getManualSubscriptionReceipts,
  getDeadAgentTriggerDeliveryKeys,
} = require('~/models');

const router = express.Router();
router.use(requireJwtAuth);

const checkUse = generateCheckAccess({
  permissionType: PermissionTypes.AGENT_EVENTS,
  permissions: [Permissions.USE],
  getRoleByName,
});
const checkCreate = generateCheckAccess({
  permissionType: PermissionTypes.AGENT_EVENTS,
  permissions: [Permissions.USE, Permissions.CREATE],
  getRoleByName,
});

// Thin wiring over the TypeScript implementation in packages/api: an owner's event
// subscriptions, the connections they can pick, and the grant each subscription holds.
const handlers = createSubscriptionHandlers({
  subscriptions: createSubscriptions(mongoose),
  watches: createWatches(mongoose),
  connections: createConnections(mongoose),
  access: resolveAgentFireAccess,
  projects: { getRoleByName, getChatProjectGrant },
  getAppConfig,
  manual: {
    enqueue: enqueueAgentTrigger,
    checkManualGrant: (subscription) =>
      require('~/server/services/Events/subject').checkManualGrant(subscription),
  },
  grants: () => require('~/server/services/Events/subject').service,
  grantStates: (owner) => require('~/server/services/Events/subject').grantStates(owner),
  runs: createTriggerRuns(mongoose),
  receipts: getManualSubscriptionReceipts,
  dead: getDeadAgentTriggerDeliveryKeys,
  log: createEventLogs(mongoose),
  bounds: () => require('~/server/services/Events/subject').bounds(),
  usable: (connection, user) =>
    require('~/server/services/Events/sharing').usable(connection, user),
  visible: (resourceIds, user) =>
    require('~/server/services/Events/sharing').visible(resourceIds, user),
  tokens: tokens.upkeep,
});

const watches = createWatchHandlers({
  watches: createWatches(mongoose),
  subscriptions: createSubscriptions(mongoose),
});

// Setting events up is held by the events system grants alone: neither admin access nor the
// `AGENT_EVENTS` role permission is asked for, so whoever is given the grant can connect a
// provider without also being someone who builds agents. Each handler reads and writes the
// caller's own tenant.
const requireReadEvents = requireCapability(SystemCapabilities.READ_EVENTS);
const requireManageEvents = requireCapability(SystemCapabilities.MANAGE_EVENTS);
const setup = createSetupHandlers({
  has: hasCapability,
  getRoleByName,
  connections: createConnections(mongoose),
  subscriptions: createSubscriptions(mongoose),
  watches: createWatches(mongoose),
  usable: (connection, user) =>
    require('~/server/services/Events/sharing').usable(connection, user),
  describe: (connections, user) =>
    require('~/server/services/Events/sharing').describe(connections, user),
});

// The dead letters of the agent trigger queue, for the caller's tenant. Requeueing one runs an
// agent as the delivery's owner, so it is held by the manage grant and written to the audit log.
const dead = createAdminDeadLetterHandlers({
  letters: agentTriggerDeadLetters,
  recordAuditEntry,
  auditFailClosed: isAuditFailClosed(),
});

router.get('/setup/access', setup.access);
router.get('/setup/dead', requireReadEvents, dead.list);
router.post('/setup/dead/:id/requeue', requireManageEvents, dead.requeue);
router.delete('/setup/dead/:id', requireManageEvents, dead.dismiss);
router.get('/setup/connections', setup.listable, connections.list);
router.post('/setup/connections/install', requireManageEvents, connections.install);
router.post('/setup/connections', requireManageEvents, connections.bind);
// A token connection's owner is told what removing it stops; the handler holds anyone without
// `read:events` to the token connections they may remove.
router.get('/setup/connections/:id/usage', setup.listable, setup.usage);
router.patch('/setup/connections/:id', requireManageEvents, connections.mark);
router.delete('/setup/connections/:id', requireManageEvents, connections.remove);
router.get('/setup/activity', requireManageEvents, handlers.tenantFeed);
router.get('/setup/sources', setup.listable, sources.list);
router.post('/setup/sources', requireManageEvents, sources.create);
router.post('/setup/sources/:id/rotate', requireManageEvents, sources.rotate);
router.post('/setup/sources/:id/retire', requireManageEvents, sources.retire);
router.delete('/setup/sources/:id', requireManageEvents, sources.remove);
// A GitHub token connection is someone's own credential: whoever may set events up adds one,
// owns it, and may remove it; the handlers check the owner's delete bit.
router.post('/setup/tokens', setup.listable, tokens.create);
router.delete('/setup/tokens/:id', setup.listable, tokens.remove);

router.get('/connections', checkUse, handlers.connections);
router.get('/activity', checkUse, handlers.feed);
router.get('/subscriptions', checkUse, handlers.list);
router.get('/subscriptions/grants', checkUse, handlers.grants);
router.post('/subscriptions', checkCreate, handlers.create);
router.post('/subscriptions/offer', checkCreate, handlers.offer);
router.patch('/subscriptions/:id', checkCreate, handlers.update);
router.delete('/subscriptions/:id', checkUse, handlers.remove);
router.post(
  '/subscriptions/:id/run',
  ...(isEnabled(process.env.LIMIT_MESSAGE_IP) ? [messageIpLimiter] : []),
  checkCreate,
  handlers.run,
);
router.get('/subscriptions/:id/runs', checkUse, handlers.runs);
router.get('/subscriptions/:id/runs/:key', checkUse, handlers.receipt);
router.get('/subscriptions/:id/activity', checkUse, handlers.activity);
router.post('/subscriptions/:id/test', checkUse, handlers.test);
router.get('/subscriptions/:id/grant', checkUse, handlers.grant.get);
router.post('/subscriptions/:id/grant', checkCreate, handlers.grant.confirm);
router.delete('/subscriptions/:id/grant', checkUse, handlers.grant.revoke);
router.get('/watches', checkUse, watches.list);
router.patch('/watches/:id', checkCreate, watches.allow);
router.delete('/watches/:id', checkUse, watches.remove);

module.exports = router;
