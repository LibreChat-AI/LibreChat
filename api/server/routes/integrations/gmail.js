const {
  initiateGmailAuth,
  handleGmailOAuthCallback,
  listGmailIntegrations,
  getGmailStatus,
  disconnectGmail,
  queryGmail,
  queryGmailSSE,
  listEmails,
  getEmail,
} = require('~/server/controllers/integrations/GmailController');
const { createIntegrationRouter } = require('./router');

/**
 * Gmail Integration Routes
 * Uses the standard integration router factory for common routes
 * Adds Gmail-specific routes via customRoutes
 */
const router = createIntegrationRouter(
  {
    // Standard OAuth routes
    initiateAuth: initiateGmailAuth,
    handleOAuthCallback: handleGmailOAuthCallback,

    // Standard integration management routes
    listIntegrations: listGmailIntegrations,
    getStatus: getGmailStatus,
    disconnect: disconnectGmail,

    // Standard query route
    query: queryGmail,
  },
  {
    // Gmail-specific routes
    customRoutes: (router, requireJwtAuth, configMiddleware, queryMiddleware) => {
      // SSE endpoint for real-time progress
      router.get('/query-sse/:id', ...queryMiddleware, queryGmailSSE);

      // Email-specific endpoints (unique to Gmail)
      router.get('/emails/:id', requireJwtAuth, listEmails);
      router.get('/email/:id/:messageId', requireJwtAuth, getEmail);
    },
  },
);

module.exports = router;
