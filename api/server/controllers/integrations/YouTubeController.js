const { logger } = require('@librechat/data-schemas');
const { escapeHtmlAttribute, startSseKeepalive } = require('@librechat/api');
const { youtubeOAuthService } = require('~/server/services/Integrations/GoogleOAuthService');
const youtubeService = require('~/server/services/Integrations/YouTubeService');

/** Quiet time after which an SSE comment frame is sent while a query runs */
const SSE_KEEPALIVE_INTERVAL_MS = 15000;

/**
 * Initiate YouTube OAuth flow
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const initiateYouTubeAuth = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      logger.warn('[YouTubeController] User ID not found in request');
      return res.status(401).json({ message: 'Unauthorized' });
    }

    logger.info('[YouTubeController] Initiating YouTube OAuth', { userId });

    const authUrl = youtubeOAuthService.getAuthUrl(userId, req);

    res.json({
      authUrl,
      message: 'Redirect user to this URL to authorize YouTube access',
    });
  } catch (error) {
    logger.error('[YouTubeController] Error initiating YouTube auth', {
      error: error.message,
      stack: error.stack,
    });
    res.status(500).json({
      message: error.message || 'Failed to initiate YouTube authentication',
    });
  }
};

/**
 * Handle OAuth callback from Google
 * Uses the unified Google OAuth callback handler
 * Gets YouTube channel info for additional context
 */
const handleYouTubeOAuthCallback = async (req, res) => {
  try {
    const { code, state, error } = req.query;

    if (error) {
      logger.error('[YouTubeController] OAuth error', { error });
      return res.status(400).send(`
        <html>
          <body>
            <h1>Authentication Failed</h1>
            <p>Error: ${escapeHtmlAttribute(String(error))}</p>
            <p>You can close this window.</p>
            <script>
              setTimeout(() => window.close(), 3000);
            </script>
          </body>
        </html>
      `);
    }

    if (!code || !state) {
      return res.status(400).send(`
        <html>
          <body>
            <h1>Authentication Failed</h1>
            <p>Missing authorization code or state parameter.</p>
            <p>You can close this window.</p>
            <script>
              setTimeout(() => window.close(), 3000);
            </script>
          </body>
        </html>
      `);
    }

    // Verify state parameter
    const stateData = youtubeOAuthService.verifyState(state, req);
    const userId = stateData.userId;

    logger.info('[YouTubeController] Processing YouTube OAuth callback', { userId });

    const tokens = await youtubeOAuthService.exchangeCodeForTokens(code, stateData.redirectUri);
    const userEmail = await youtubeService.getUserEmail(tokens);
    const channelInfo = await youtubeService.getChannelInfo(tokens);

    const integration = await youtubeService.createIntegration({
      userId,
      tokens,
      userEmail,
      channelTitle: channelInfo.channelTitle,
      channelId: channelInfo.channelId,
    });

    logger.info('[YouTubeController] YouTube Integration created successfully', {
      integrationId: integration._id,
      userEmail,
      channelTitle: channelInfo.channelTitle,
    });

    const postMessageData = {
      type: 'YOUTUBE_OAUTH_SUCCESS',
      integrationId: integration._id.toString(),
      userEmail,
      channelTitle: channelInfo.channelTitle,
      channelId: channelInfo.channelId,
    };

    const targetOrigin = youtubeOAuthService.getClientOrigin(stateData.redirectUri);
    res.send(`
      <html>
        <body>
          <p>YouTube channel connected successfully. You can close this window now.</p>
          <script>
            if (window.opener) {
              window.opener.postMessage(${JSON.stringify(postMessageData).replace(/</g, '\\u003c')}, ${JSON.stringify(targetOrigin).replace(/</g, '\\u003c')});
            }
            setTimeout(() => window.close(), 100);
          </script>
        </body>
      </html>
    `);
  } catch (error) {
    logger.error('[YouTubeController] Error handling YouTube OAuth callback', {
      error: error.message,
      stack: error.stack,
    });

    res.status(500).send(`
      <html>
        <body>
          <h1>Authentication Failed</h1>
          <p>Error: ${escapeHtmlAttribute(String(error.message))}</p>
          <p>You can close this window.</p>
          <script>
            setTimeout(() => window.close(), 5000);
          </script>
        </body>
      </html>
    `);
  }
};

/**
 * Get list of YouTube integrations for the user
 * Auto-disconnects expired integrations
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const listYouTubeIntegrations = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const integrations = await youtubeService.listIntegrations(userId);

    // Filter out expired integrations and auto-disconnect them
    const validIntegrations = [];
    for (const int of integrations) {
      const expiryCheck = await youtubeService.resolveTokenExpiry(int);
      if (expiryCheck.isExpired) {
        logger.info('[YouTubeController] Auto-disconnecting expired integration', {
          integrationId: int._id,
          userId,
        });
        await youtubeService.disconnectIntegration(int._id);
      } else {
        validIntegrations.push(int);
      }
    }

    res.json({
      integrations: validIntegrations.map((int) => ({
        id: int._id,
        name: int.name,
        userEmail: int.config.userEmail,
        channelTitle: int.config.channelTitle,
        channelId: int.config.channelId,
        status: int.status,
        createdAt: int.createdAt,
        lastSyncedAt: int.metadata?.lastSyncedAt,
      })),
    });
  } catch (error) {
    logger.error('[YouTubeController] Error listing YouTube integrations', {
      error: error.message,
    });
    res.status(500).json({
      message: 'Failed to list YouTube integrations',
    });
  }
};

/**
 * Get status of a YouTube integration
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const getYouTubeStatus = async (req, res) => {
  try {
    const userId = req.user?.id;
    const { id } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const status = await youtubeService.getIntegrationStatus(id);

    if (status.integration.user.toString() !== userId) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    res.json({
      integration: {
        id: status.integration._id,
        name: status.integration.name,
        userEmail: status.integration.config.userEmail,
        channelTitle: status.integration.config.channelTitle,
        channelId: status.integration.config.channelId,
        status: status.integration.status,
        createdAt: status.integration.createdAt,
      },
      isExpired: status.isExpired,
      canRefresh: status.canRefresh,
    });
  } catch (error) {
    logger.error('[YouTubeController] Error getting YouTube status', {
      error: error.message,
    });
    res.status(500).json({
      message: 'Failed to get YouTube status',
    });
  }
};

/**
 * Disconnect YouTube integration
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const disconnectYouTube = async (req, res) => {
  try {
    const userId = req.user?.id;
    const { id } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const status = await youtubeService.getIntegrationStatus(id);
    if (status.integration.user.toString() !== userId) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    await youtubeService.disconnectIntegration(id);

    res.json({
      message: 'YouTube integration disconnected successfully',
    });
  } catch (error) {
    logger.error('[YouTubeController] Error disconnecting YouTube', {
      error: error.message,
    });
    res.status(500).json({
      message: 'Failed to disconnect YouTube integration',
    });
  }
};

/**
 * Query YouTube with natural language
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const queryYouTube = async (req, res) => {
  /** Backstop above the service's 120s budget, below the client's own request timeout */
  const controllerTimeoutMs = 123000;
  let timeoutHandle;

  try {
    // Set up controller-level timeout
    timeoutHandle = setTimeout(() => {
      logger.warn('[YouTubeController] Query request timeout', {
        userId: req.user?.id,
        integrationId: req.params.id,
      });

      if (!res.headersSent) {
        res.status(504).json({
          message:
            'YouTube query timeout - the request took too long to complete. Please try again.',
          code: 'QUERY_TIMEOUT',
        });
      }
    }, controllerTimeoutMs);

    const userId = req.user?.id;
    const { id } = req.params;
    const { query, modelName, endpoint } = req.body;

    if (!userId) {
      clearTimeout(timeoutHandle);
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!id) {
      clearTimeout(timeoutHandle);
      return res.status(400).json({ message: 'Integration ID is required' });
    }

    if (!query) {
      clearTimeout(timeoutHandle);
      return res.status(400).json({ message: 'Query is required' });
    }

    const status = await youtubeService.getIntegrationStatus(id);
    if (status.integration.user.toString() !== userId) {
      clearTimeout(timeoutHandle);
      return res.status(403).json({ message: 'Forbidden' });
    }

    logger.info('[YouTubeController] Processing YouTube query', {
      userId,
      integrationId: id,
      query,
    });

    const result = await youtubeService.queryChannelData(
      id,
      query,
      { modelName, endpoint },
      null,
      req,
    );

    clearTimeout(timeoutHandle);

    res.json({
      message: 'YouTube query processed successfully',
      result,
    });
  } catch (error) {
    clearTimeout(timeoutHandle);
    logger.error('[YouTubeController] Error processing YouTube query', {
      error: error.message,
      stack: error.stack,
    });
    res.status(500).json({
      message: 'Failed to process YouTube query',
      error: error.message,
    });
  }
};

/**
 * SSE endpoint for real-time query progress
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const queryYouTubeSSE = async (req, res) => {
  const userId = req.user?.id;
  const { id } = req.params;
  const { query, modelName, endpoint } = req.query;
  let stopKeepalive = () => {};

  try {
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!query) {
      return res.status(400).json({ message: 'Query is required' });
    }

    // Set SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // Disable nginx buffering
    res.flushHeaders();
    // Comment frames keep proxies from closing the stream while a slow model is quiet
    stopKeepalive = startSseKeepalive(res, SSE_KEEPALIVE_INTERVAL_MS);

    // Verify ownership and token status
    let status;
    try {
      status = await youtubeService.getIntegrationStatus(id);
    } catch {
      const errorData = {
        error: 'Failed to verify YouTube integration',
        code: 'INTEGRATION_ERROR',
      };
      res.write(`data: ${JSON.stringify(errorData)}\n\n`);
      return res.end();
    }

    if (status.integration.user.toString() !== userId) {
      const errorData = { error: 'Forbidden', code: 'FORBIDDEN' };
      res.write(`data: ${JSON.stringify(errorData)}\n\n`);
      return res.end();
    }

    if (status.isExpired) {
      const errorData = {
        error: 'YouTube authorization expired',
        code: 'TOKEN_EXPIRED',
      };
      res.write(`data: ${JSON.stringify(errorData)}\n\n`);
      return res.end();
    }

    // Progress callback sends SSE events
    const sendProgress = (progressData) => {
      try {
        res.write(`data: ${JSON.stringify(progressData)}\n\n`);
      } catch (writeError) {
        logger.error('[YouTubeController SSE] Error writing progress', {
          error: writeError.message,
        });
      }
    };

    logger.info('[YouTubeController SSE] Starting YouTube query with progress', {
      userId,
      integrationId: id,
      query,
      modelName,
      endpoint,
    });

    // Reconstruct req.body from query params for service compatibility
    req.body = {
      query,
      modelName,
      endpoint,
    };
    req.res = res; // Attach res to req for LLM client initialization

    // Execute with progress updates
    const result = await youtubeService.queryChannelDataSSE(
      id,
      query,
      { modelName, endpoint },
      sendProgress,
      req,
    );

    // Send final result with correct key name (results, not result)
    res.write(`data: ${JSON.stringify({ complete: true, results: result })}\n\n`);
    res.end();
  } catch (error) {
    logger.error('[YouTubeController SSE] Error in SSE query', {
      error: error.message,
      stack: error.stack,
    });

    const errorData = {
      complete: true, // Signal completion even on error
      error: error.message || 'Failed to query YouTube',
      code: 'QUERY_ERROR',
    };

    try {
      res.write(`data: ${JSON.stringify(errorData)}\n\n`);
      res.end();
    } catch (writeError) {
      // Connection might be closed
      logger.error('[YouTubeController SSE] Failed to send error', {
        error: writeError.message,
      });
    }
  } finally {
    stopKeepalive();
  }
};

module.exports = {
  initiateYouTubeAuth,
  handleYouTubeOAuthCallback,
  listYouTubeIntegrations,
  getYouTubeStatus,
  disconnectYouTube,
  queryYouTube,
  queryYouTubeSSE,
};
