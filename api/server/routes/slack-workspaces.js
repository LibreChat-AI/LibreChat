const express = require('express');
const { setOAuthSession, preAuthTenantMiddleware } = require('@librechat/api');
const { checkBan, requireJwtAuth, requireSameOrigin } = require('~/server/middleware');
const { markOAuthNavigation } = require('~/server/middleware/oauthNavigation');
const { loginLimiter } = require('~/server/middleware/limiters');
const handlers = require('~/server/services/SlackWorkspaces');
const admin = require('~/server/services/SlackWorkspaceAdmin');

const router = express.Router();
router.get(
  '/workspaces/oauth/callback',
  preAuthTenantMiddleware,
  markOAuthNavigation,
  loginLimiter,
  handlers.callback,
);
router.get('/workspaces', requireJwtAuth, checkBan, handlers.list);
router.get('/workspaces/apps', requireJwtAuth, checkBan, handlers.apps);
router.put('/workspaces/apps', requireJwtAuth, checkBan, requireSameOrigin, handlers.configureApp);
router.post(
  '/workspaces/apps/setup',
  requireJwtAuth,
  checkBan,
  requireSameOrigin,
  handlers.openSetup,
);
router.post(
  '/workspaces/apps/:appId/remove',
  requireJwtAuth,
  checkBan,
  requireSameOrigin,
  handlers.removeApp,
);
router.get('/workspaces/:workspaceId/managers', requireJwtAuth, checkBan, handlers.managers);
router.get(
  '/workspaces/:workspaceId/managers/search',
  requireJwtAuth,
  checkBan,
  handlers.searchManagers,
);
router.put(
  '/workspaces/:workspaceId/managers',
  requireJwtAuth,
  checkBan,
  requireSameOrigin,
  handlers.updateManagers,
);
router.get('/workspaces/:workspaceId/channels', requireJwtAuth, checkBan, admin.channels);
router.post(
  '/workspaces/:workspaceId/test',
  requireJwtAuth,
  checkBan,
  requireSameOrigin,
  admin.test,
);
router.get('/workspaces/:workspaceId/routes', requireJwtAuth, checkBan, admin.routes);
router.put(
  '/workspaces/:workspaceId/routes',
  requireJwtAuth,
  checkBan,
  requireSameOrigin,
  admin.assignRoute,
);
router.delete(
  '/workspaces/:workspaceId/routes',
  requireJwtAuth,
  checkBan,
  requireSameOrigin,
  admin.removeRoute,
);
router.get('/workspaces/:workspaceId', requireJwtAuth, checkBan, handlers.get);
router.delete(
  '/workspaces/attempts/:flowId',
  requireJwtAuth,
  checkBan,
  requireSameOrigin,
  handlers.cancel,
);
router.post(
  '/workspaces/connect',
  requireJwtAuth,
  checkBan,
  requireSameOrigin,
  setOAuthSession,
  handlers.connect,
);
router.delete(
  '/workspaces/:workspaceId',
  requireJwtAuth,
  checkBan,
  requireSameOrigin,
  handlers.disconnect,
);
router.post(
  '/workspaces/:workspaceId/remove',
  requireJwtAuth,
  checkBan,
  requireSameOrigin,
  handlers.remove,
);
module.exports = router;
