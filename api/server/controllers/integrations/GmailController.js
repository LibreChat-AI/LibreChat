const { logger } = require('@librechat/data-schemas');
const { startSseKeepalive } = require('@librechat/api');
const { gmailOAuthService } = require('~/server/services/Integrations/GoogleOAuthService');
const gmailService = require('~/server/services/Integrations/GmailService');
const {
  createGoogleOAuthCallback,
} = require('~/server/controllers/integrations/GoogleOAuthController');

/** Quiet time after which an SSE comment frame is sent while a query runs */
const SSE_KEEPALIVE_INTERVAL_MS = 15000;

/**
 * Initiate Gmail OAuth flow
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const initiateGmailAuth = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      logger.warn('[GmailController] User ID not found in request');
      return res.status(401).json({ message: 'Unauthorized' });
    }

    logger.info('[GmailController] Initiating Gmail OAuth', { userId });

    const authUrl = gmailOAuthService.getAuthUrl(userId, req);

    res.json({
      authUrl,
      message: 'Redirect user to this URL to authorize Gmail access',
    });
  } catch (error) {
    logger.error('[GmailController] Error initiating Gmail auth', {
      error: error.message,
      stack: error.stack,
    });
    res.status(500).json({
      message: error.message || 'Failed to initiate Gmail authentication',
    });
  }
};

/**
 * Handle OAuth callback from Google
 * Uses the unified Google OAuth callback handler
 */
const handleGmailOAuthCallback = createGoogleOAuthCallback({
  integrationType: 'gmail',
  oauthService: gmailOAuthService,
  integrationService: gmailService,
});

/**
 * Get list of Gmail integrations for the user
 * Auto-disconnects expired integrations
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const listGmailIntegrations = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const integrations = await gmailService.listIntegrations(userId);

    // Filter out expired integrations and auto-disconnect them
    const validIntegrations = [];
    for (const int of integrations) {
      const expiryCheck = await gmailService.resolveTokenExpiry(int);
      if (expiryCheck.isExpired) {
        logger.info('[GmailController] Auto-disconnecting expired integration', {
          integrationId: int._id,
          userId,
        });
        await gmailService.disconnectIntegration(int._id);
      } else {
        validIntegrations.push(int);
      }
    }

    res.json({
      integrations: validIntegrations.map((int) => ({
        id: int._id,
        name: int.name,
        userEmail: int.config.userEmail,
        status: int.status,
        createdAt: int.createdAt,
        lastSyncedAt: int.metadata?.lastSyncedAt,
      })),
    });
  } catch (error) {
    logger.error('[GmailController] Error listing Gmail integrations', {
      error: error.message,
    });
    res.status(500).json({
      message: 'Failed to list Gmail integrations',
    });
  }
};

/**
 * Get status of a Gmail integration
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const getGmailStatus = async (req, res) => {
  try {
    const userId = req.user?.id;
    const { id } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const status = await gmailService.getIntegrationStatus(id);

    if (status.integration.user.toString() !== userId) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    res.json({
      integration: {
        id: status.integration._id,
        name: status.integration.name,
        userEmail: status.integration.config.userEmail,
        status: status.integration.status,
        createdAt: status.integration.createdAt,
      },
      isExpired: status.isExpired,
      canRefresh: status.canRefresh,
    });
  } catch (error) {
    logger.error('[GmailController] Error getting Gmail status', {
      error: error.message,
    });
    res.status(500).json({
      message: 'Failed to get Gmail status',
    });
  }
};

/**
 * Disconnect Gmail integration
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const disconnectGmail = async (req, res) => {
  try {
    const userId = req.user?.id;
    const { id } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const status = await gmailService.getIntegrationStatus(id);
    if (status.integration.user.toString() !== userId) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    await gmailService.disconnectIntegration(id);

    res.json({
      message: 'Gmail integration disconnected successfully',
    });
  } catch (error) {
    logger.error('[GmailController] Error disconnecting Gmail', {
      error: error.message,
    });
    res.status(500).json({
      message: 'Failed to disconnect Gmail integration',
    });
  }
};

/**
 * Query Gmail with natural language
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const queryGmail = async (req, res) => {
  /** Backstop above the service's 120s budget, below the client's own request timeout */
  const controllerTimeoutMs = 123000;
  let timeoutHandle;

  try {
    // Set up controller-level timeout
    timeoutHandle = setTimeout(() => {
      logger.warn('[GmailController] Query request timeout', {
        userId: req.user?.id,
        integrationId: req.params.id,
      });

      if (!res.headersSent) {
        res.status(504).json({
          message: 'Gmail query timeout - the request took too long to complete. Please try again.',
          code: 'QUERY_TIMEOUT',
        });
      }
    }, controllerTimeoutMs);

    const userId = req.user?.id;
    const { id } = req.params;
    const { query } = req.body;

    if (!userId) {
      clearTimeout(timeoutHandle);
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!query) {
      clearTimeout(timeoutHandle);
      return res.status(400).json({ message: 'Query is required' });
    }

    // Verify ownership and check token expiry
    let status;
    try {
      status = await gmailService.getIntegrationStatus(id);
    } catch (statusError) {
      clearTimeout(timeoutHandle);
      logger.error('[GmailController] Failed to get integration status', {
        integrationId: id,
        error: statusError.message,
      });
      return res.status(500).json({
        message: 'Failed to verify Gmail integration. Please reconnect.',
        code: 'INTEGRATION_ERROR',
      });
    }

    if (status.integration.user.toString() !== userId) {
      clearTimeout(timeoutHandle);
      return res.status(403).json({ message: 'Forbidden' });
    }

    // Check if token has expired
    if (status.isExpired) {
      clearTimeout(timeoutHandle);
      logger.warn('[GmailController] Gmail token expired, rejecting query', {
        userId,
        integrationId: id,
        reason: status.expiryCheck?.reason,
      });
      return res.status(401).json({
        error: 'Token expired',
        code: 'TOKEN_EXPIRED',
        message: 'Gmail authorization expired. Please reconnect your account.',
        expiredAt: new Date(status.expiryCheck?.expiresAt),
      });
    }

    logger.info('[GmailController] Querying Gmail', {
      userId,
      integrationId: id,
      query,
    });

    // Service handles getting Azure OpenAI config internally
    let results;
    try {
      results = await gmailService.searchEmailsWithLLM(id, query, req);
    } catch (queryError) {
      clearTimeout(timeoutHandle);

      // Distinguish between different error types
      if (queryError.message.includes('timed out')) {
        logger.warn('[GmailController] Gmail query timed out', {
          integrationId: id,
          error: queryError.message,
        });
        return res.status(504).json({
          message:
            'Gmail query took too long to complete. Please try with a simpler query or try again later.',
          code: 'QUERY_TIMEOUT',
        });
      }

      if (
        queryError.message.includes('authorization expired') ||
        queryError.message.includes('invalid_grant')
      ) {
        logger.warn('[GmailController] Gmail token expired during query', {
          integrationId: id,
          error: queryError.message,
        });
        return res.status(401).json({
          error: 'Token expired',
          code: 'TOKEN_EXPIRED',
          message: 'Gmail authorization expired. Please reconnect your account.',
        });
      }

      logger.error('[GmailController] Error querying Gmail', {
        error: queryError.message,
        stack: queryError.stack,
      });
      return res.status(500).json({
        message: queryError.message || 'Failed to query Gmail',
        code: 'QUERY_ERROR',
      });
    }

    clearTimeout(timeoutHandle);
    res.json({
      message: 'Gmail query completed successfully',
      results,
    });
  } catch (error) {
    clearTimeout(timeoutHandle);
    logger.error('[GmailController] Error querying Gmail', {
      error: error.message,
      stack: error.stack,
    });
    res.status(500).json({
      message: error.message || 'Failed to query Gmail',
      code: 'INTERNAL_ERROR',
    });
  }
};

/**
 * Query Gmail with SSE real-time progress updates
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const queryGmailSSE = async (req, res) => {
  const userId = req.user?.id;
  const { id } = req.params;
  const { query, maxResults, modelName, endpoint } = req.query;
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
      status = await gmailService.getIntegrationStatus(id);
    } catch {
      const errorData = {
        error: 'Failed to verify Gmail integration',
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
        error: 'Gmail authorization expired',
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
        logger.error('[GmailController SSE] Error writing progress', {
          error: writeError.message,
        });
      }
    };

    logger.info('[GmailController SSE] Starting Gmail query with progress', {
      userId,
      integrationId: id,
      query,
      modelName,
      endpoint,
    });

    // Reconstruct req.body from query params for service compatibility
    req.body = {
      query,
      maxResults: maxResults
        ? parseInt(maxResults, 10)
        : parseInt(process.env.GMAIL_MAX_RESULTS || '10', 10),
      modelName,
      endpoint,
    };
    req.res = res; // Attach res to req for LLM client initialization

    // Execute with progress updates
    const results = await gmailService.searchEmailsWithLLM(id, query, req, sendProgress);

    // Send final result
    res.write(`data: ${JSON.stringify({ complete: true, results })}\n\n`);
    res.end();
  } catch (error) {
    logger.error('[GmailController SSE] Error in SSE query', {
      error: error.message,
      stack: error.stack,
    });

    const errorData = {
      complete: true, // Signal completion even on error
      error: error.message || 'Failed to query Gmail',
      code: 'QUERY_ERROR',
    };

    try {
      res.write(`data: ${JSON.stringify(errorData)}\n\n`);
      res.end();
    } catch (writeError) {
      // Connection might be closed
      logger.error('[GmailController SSE] Failed to send error', {
        error: writeError.message,
      });
    }
  } finally {
    stopKeepalive();
  }
};

/**
 * List emails with optional query
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const listEmails = async (req, res) => {
  try {
    const userId = req.user?.id;
    const { id } = req.params;
    const { query, maxResults, pageToken } = req.query;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Verify ownership and check token expiry
    const status = await gmailService.getIntegrationStatus(id);
    if (status.integration.user.toString() !== userId) {
      return res.status(403).json({ message: 'Forbidden' });
    }
    // Check if token has expired
    if (status.isExpired) {
      logger.warn('[GmailController] Gmail token expired, rejecting list request', {
        userId,
        integrationId: id,
      });
      return res.status(401).json({
        error: 'Token expired',
        code: 'TOKEN_EXPIRED',
        message: 'Gmail authorization expired. Please reconnect your account.',
        expiredAt: new Date(status.expiryCheck?.expiresAt),
      });
    }

    const results = await gmailService.listEmails(id, {
      query,
      maxResults: maxResults
        ? parseInt(maxResults, 10)
        : parseInt(process.env.GMAIL_MAX_RESULTS || '10', 10),
      pageToken,
    });

    res.json(results);
  } catch (error) {
    logger.error('[GmailController] Error listing emails', {
      error: error.message,
    });
    res.status(500).json({
      message: 'Failed to list emails',
    });
  }
};

/**
 * Get a single email by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const getEmail = async (req, res) => {
  try {
    const userId = req.user?.id;
    const { id, messageId } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Verify ownership and check token expiry
    const status = await gmailService.getIntegrationStatus(id);
    if (status.integration.user.toString() !== userId) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    // Check if token has expired
    if (status.isExpired) {
      logger.warn('[GmailController] Gmail token expired, rejecting get request', {
        userId,
        integrationId: id,
      });
      return res.status(401).json({
        error: 'Token expired',
        code: 'TOKEN_EXPIRED',
        message: 'Gmail authorization expired. Please reconnect your account.',
        expiredAt: new Date(status.expiryCheck?.expiresAt),
      });
    }

    const email = await gmailService.getEmail(id, messageId);

    res.json({ email });
  } catch (error) {
    logger.error('[GmailController] Error getting email', {
      error: error.message,
    });
    res.status(500).json({
      message: 'Failed to get email',
    });
  }
};

module.exports = {
  initiateGmailAuth,
  handleGmailOAuthCallback,
  listGmailIntegrations,
  getGmailStatus,
  disconnectGmail,
  queryGmail,
  queryGmailSSE,
  listEmails,
  getEmail,
};
