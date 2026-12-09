const express = require('express');
const { setOAuthSession, preAuthTenantMiddleware } = require('@librechat/api');
const { requireJwtAuth, requireSameOrigin } = require('~/server/middleware');
const { markOAuthNavigation } = require('~/server/middleware/oauthNavigation');
const { loginLimiter } = require('~/server/middleware/limiters');
const handlers = require('~/server/services/DiscordManagement');

const control = require('~/server/services/DiscordControl');

const router = express.Router();
router.post('/control/work', control.work);
router.get('/control/bootstrap', control.bootstrap);
router.post('/control/:applicationId/ack/:eventId', control.flushed);
router.post('/control/:applicationId/interaction', control.interaction);
router.get(
  '/oauth/callback',
  preAuthTenantMiddleware,
  markOAuthNavigation,
  loginLimiter,
  handlers.callback,
);
router.get('/agents/:agentId/bindings', requireJwtAuth, handlers.agentBindings);
router.get('/agents/:agentId/binding', requireJwtAuth, handlers.binding);
router.put('/agents/:agentId/binding', requireJwtAuth, requireSameOrigin, handlers.bind);
router.delete('/agents/:agentId/binding', requireJwtAuth, requireSameOrigin, handlers.unbind);
router.get('/apps/:applicationId/commands', requireJwtAuth, handlers.commands);
router.post('/apps/:applicationId/commands', requireJwtAuth, requireSameOrigin, handlers.commands);
router.get('/apps', requireJwtAuth, handlers.applications);
router.get('/guilds', requireJwtAuth, handlers.guilds);
router.delete('/guilds/:installationId', requireJwtAuth, requireSameOrigin, handlers.disconnect);
router.put('/apps', requireJwtAuth, requireSameOrigin, handlers.configure);
router.post('/connect', requireJwtAuth, requireSameOrigin, setOAuthSession, handlers.connect);
router.delete('/attempts/:flowId', requireJwtAuth, requireSameOrigin, handlers.cancel);
module.exports = router;
