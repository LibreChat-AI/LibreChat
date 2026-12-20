const {
  initiateYouTubeAuth,
  handleYouTubeOAuthCallback,
  listYouTubeIntegrations,
  getYouTubeStatus,
  disconnectYouTube,
  queryYouTube,
  queryYouTubeSSE,
} = require('~/server/controllers/integrations/YouTubeController');
const { createIntegrationRouter } = require('./router');

/**
 * YouTube Integration Routes
 * Uses the standard integration router factory for common routes
 * Adds YouTube-specific routes via customRoutes
 */
const router = createIntegrationRouter(
  {
    // Standard OAuth routes
    initiateAuth: initiateYouTubeAuth,
    handleOAuthCallback: handleYouTubeOAuthCallback,

    // Standard integration management routes
    listIntegrations: listYouTubeIntegrations,
    getStatus: getYouTubeStatus,
    disconnect: disconnectYouTube,

    // Standard query route
    query: queryYouTube,
  },
  {
    // YouTube-specific routes
    customRoutes: (router, requireJwtAuth, configMiddleware, queryMiddleware) => {
      // SSE endpoint for real-time progress
      router.get('/query-sse/:id', ...queryMiddleware, queryYouTubeSSE);
    },
  },
);

module.exports = router;
