const express = require('express');
const { setOAuthSession, preAuthTenantMiddleware } = require('@librechat/api');
const { requireJwtAuth, requireSameOrigin } = require('~/server/middleware');
const { markOAuthNavigation } = require('~/server/middleware/oauthNavigation');
const { loginLimiter } = require('~/server/middleware/limiters');
const handlers = require('~/server/services/DiscordManagement');
const limits = require('~/server/services/DiscordLimits');

const control = require('~/server/services/DiscordControl');

const router = express.Router();
router.post('/control/work', control.work);
router.get('/control/bootstrap', control.bootstrap);
router.get('/control/keys', control.manifest);
router.post('/control/:applicationId/ack/:eventId', control.flushed);
router.post('/control/:applicationId/interaction', control.interaction);
router.get(
  '/oauth/callback',
  preAuthTenantMiddleware,
  markOAuthNavigation,
  loginLimiter,
  handlers.callback,
);
router.get('/agents/:agentId/bindings', requireJwtAuth, limits.reads, handlers.agentBindings);
router.get('/agents/:agentId/binding', requireJwtAuth, limits.inspect, handlers.binding);
router.put(
  '/agents/:agentId/binding',
  requireJwtAuth,
  requireSameOrigin,
  limits.writes,
  handlers.bind,
);
router.delete(
  '/agents/:agentId/binding',
  requireJwtAuth,
  requireSameOrigin,
  limits.writes,
  handlers.unbind,
);
router.get('/apps/:applicationId/commands', requireJwtAuth, limits.reads, handlers.commands);
router.post(
  '/apps/:applicationId/commands',
  requireJwtAuth,
  requireSameOrigin,
  limits.writes,
  handlers.commands,
);
router.get('/apps', requireJwtAuth, limits.reads, handlers.applications);
router.get('/guilds', requireJwtAuth, limits.reads, handlers.guilds);
router.delete(
  '/guilds/:installationId',
  requireJwtAuth,
  requireSameOrigin,
  limits.writes,
  handlers.disconnect,
);
router.put('/apps', requireJwtAuth, requireSameOrigin, limits.writes, handlers.configure);
router.delete(
  '/apps/:applicationId',
  requireJwtAuth,
  requireSameOrigin,
  limits.writes,
  handlers.remove,
);
router.post(
  '/connect',
  requireJwtAuth,
  requireSameOrigin,
  limits.writes,
  setOAuthSession,
  handlers.connect,
);
router.delete(
  '/attempts/:flowId',
  requireJwtAuth,
  requireSameOrigin,
  limits.writes,
  handlers.cancel,
);
module.exports = router;
