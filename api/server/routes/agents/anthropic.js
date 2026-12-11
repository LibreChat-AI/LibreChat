const express = require('express');
const {
  admitAnthropicMessages,
  admitResponsesOutputProtection,
  installMessagesTransport,
  restoreResponseToolSchemas,
} = require('@librechat/api');
const { createResponse } = require('~/server/controllers/agents/responses');
const { checkBan, configMiddleware, requireTermsAcceptance } = require('~/server/middleware');
const {
  preAuthTenantMiddleware,
  requireRemoteAgentAuth,
  checkRemoteAgentsFeature,
  checkAgentPermission,
} = require('./middleware');

const router = express.Router();
router.post(
  '/',
  installMessagesTransport,
  preAuthTenantMiddleware,
  requireRemoteAgentAuth,
  checkBan,
  requireTermsAcceptance,
  configMiddleware,
  checkRemoteAgentsFeature,
  admitResponsesOutputProtection,
  checkAgentPermission,
  restoreResponseToolSchemas,
  admitAnthropicMessages,
  createResponse,
);
module.exports = router;
