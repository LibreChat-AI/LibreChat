const express = require('express');
const { isEnabled, removePorts, limiterCache, createMessageLimiters } = require('@librechat/api');
const { checkBan, requireJwtAuth, configMiddleware } = require('~/server/middleware');
const { requireIntegrationModel } = require('~/server/services/Integrations/IntegrationModel');
const { logViolation } = require('~/cache');

const { LIMIT_MESSAGE_IP, LIMIT_MESSAGE_USER } = process.env ?? {};

/**
 * A query spends model calls like a chat message, so it counts against the same message limits
 * (same settings and limiter namespaces as the chat routes). These routes carry no chat message,
 * so a refusal is a plain 429 instead of a chat error message.
 */
const { messageIpLimiter, messageUserLimiter } = createMessageLimiters({
  env: process.env,
  limiterCache,
  removePorts,
  logViolation,
  denyRequest: async (_req, res, details) =>
    res.status(429).json({ message: 'Too many requests', code: 'MESSAGE_LIMIT', ...details }),
});

/** Guards every query route, in the chat routes' order: auth, bans, message limits, config, model */
const queryMiddleware = [
  requireJwtAuth,
  checkBan,
  ...(isEnabled(LIMIT_MESSAGE_IP) ? [messageIpLimiter] : []),
  ...(isEnabled(LIMIT_MESSAGE_USER) ? [messageUserLimiter] : []),
  configMiddleware,
  requireIntegrationModel,
];

/**
 * Creates a router for integrations following a standard pattern
 * This implements SSOT (Single Source of Truth) for integration routes
 *
 * @param {Object} controllers - Controller functions for this integration
 * @param {Object} options - Additional route configurations
 * @returns {express.Router} Configured router
 */
function createIntegrationRouter(controllers, options = {}) {
  const router = express.Router();

  // ============================================
  // STANDARD OAUTH ROUTES (ALL INTEGRATIONS)
  // ============================================

  // Initiate OAuth flow
  if (controllers.initiateAuth) {
    router.get('/auth/initiate', requireJwtAuth, controllers.initiateAuth);
  }

  // Handle OAuth callback
  if (controllers.handleOAuthCallback) {
    router.get('/oauth/callback', controllers.handleOAuthCallback); // No auth - handles OAuth token exchange
  }

  // ============================================
  // STANDARD INTEGRATION MANAGEMENT ROUTES
  // ============================================

  // List all integrations for current user
  if (controllers.listIntegrations) {
    router.get('/list', requireJwtAuth, controllers.listIntegrations);
  }

  // Get integration status
  if (controllers.getStatus) {
    router.get('/status/:id', requireJwtAuth, controllers.getStatus);
  }

  // Disconnect/delete integration
  if (controllers.disconnect) {
    router.delete('/:id', requireJwtAuth, controllers.disconnect);
  }

  // ============================================
  // STANDARD QUERY ROUTE (ALL INTEGRATIONS)
  // ============================================

  // Natural language query endpoint - REQUIRES configMiddleware for LLM access; the analysis
  // model is resolved and checked before the controller runs
  if (controllers.query) {
    router.post('/query/:id', ...queryMiddleware, controllers.query);
  }

  // ============================================
  // INTEGRATION-SPECIFIC ROUTES (OPTIONAL)
  // ============================================

  // Allow adding custom routes specific to this integration
  if (options.customRoutes && typeof options.customRoutes === 'function') {
    options.customRoutes(router, requireJwtAuth, configMiddleware, queryMiddleware);
  }

  return router;
}

module.exports = { createIntegrationRouter };
