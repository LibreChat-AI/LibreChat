const express = require('express');
const mongoose = require('mongoose');
const { logger, createHandoffStore } = require('@librechat/data-schemas');
const {
  createHandoffHandlers,
  createPrivateTextIngress,
  createMessageFilterPii,
  getPreinspectedPrivateText,
  reportLocatorTraversalFailure,
  admitAssistantRequest,
  validateChatMessageIds,
  createOpenIDTokenRefresh,
  handoffMessageLimiters,
} = require('@librechat/api');
const {
  requireJwtAuth,
  strictConfigMiddleware,
  checkBan,
  uaParser,
  moderateText,
  messageIpLimiter,
  messageUserLimiter,
  validateConvoAccess,
  buildEndpointOption,
  createForkLimiters,
} = require('~/server/middleware');
const { forkConversationWithAnchor, readForkTranscript } = require('~/server/utils/import/fork');
const { getAccessibleMCPServers } = require('~/server/services/MCP');
const { createOpenIDSessionTokenProvider } = require('~/server/services/OpenIDSessionRefresh');
const { checkPermission } = require('~/server/services/PermissionService');
const { initializeClient } = require('~/server/services/Endpoints/agents');
const { getAppConfig } = require('~/server/services/Config');
const AgentController = require('~/server/controllers/agents/request');
const db = require('~/models');

module.exports = function sessionHandoff(readiness) {
  const router = express.Router();
  const handlers = createHandoffHandlers({
    getAppConfig,
    loadStore: () => createHandoffStore(mongoose.connection.db),
    getUserById: db.getUserById,
    getRole: db.getPartitionRole,
    getConvo: db.getConvo,
    getAgent: db.getAgentWithVersionCount,
    checkPermission,
    fork: forkConversationWithAnchor,
    readTranscript: readForkTranscript,
    start: (req, res, next, admission) =>
      AgentController(req, res, next, initializeClient, null, admission),
    logger,
  });
  const ingress = createPrivateTextIngress({
    getLegacyPii: (req) => req.config?.messageFilter?.pii,
    getFilters: (req) => req.config?.filters,
    getKey: () => process.env.CREDS_KEY ?? '',
  });
  const filters = createMessageFilterPii({
    onTraversalFailure: reportLocatorTraversalFailure,
    getConfig: (req) => req.config?.messageFilter?.pii,
    getFilters: (req) => req.config?.filters,
    getPreinspectedText: getPreinspectedPrivateText,
    getFiles: db.getFiles,
  });
  const { forkIpLimiter, forkUserLimiter } = createForkLimiters();
  const limiters = handoffMessageLimiters(messageIpLimiter, messageUserLimiter, process.env);
  router.use(
    handlers.enabled,
    readiness,
    requireJwtAuth,
    strictConfigMiddleware,
    checkBan,
    uaParser,
  );
  router.post('/proposals', forkIpLimiter, forkUserLimiter, handlers.propose);
  router.post(
    '/confirmations',
    handlers.parseConfirmation,
    forkIpLimiter,
    forkUserLimiter,
    ingress,
    ...limiters,
    filters,
    moderateText,
    handlers.confirm,
    admitAssistantRequest,
    validateChatMessageIds,
    validateConvoAccess,
    buildEndpointOption,
    createOpenIDTokenRefresh({
      getAccessibleMCPServers,
      createOpenIDSessionTokenProvider,
      getAgent: db.getAgentWithVersionCount,
    }),
    handlers.start,
  );
  router.get('/receipts/:id', handlers.receipt);
  return router;
};
