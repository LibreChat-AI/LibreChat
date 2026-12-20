const { logger } = require('@librechat/data-schemas');
const { startSseKeepalive } = require('@librechat/api');
const { sheetsOAuthService } = require('~/server/services/Integrations/GoogleOAuthService');
const googleSheetsService = require('~/server/services/Integrations/GoogleSheetsService');
const {
  createGoogleOAuthCallback,
} = require('~/server/controllers/integrations/GoogleOAuthController');

/** Quiet time after which an SSE comment frame is sent while a query runs */
const SSE_KEEPALIVE_INTERVAL_MS = 15000;

/**
 * Initiate Google Sheets OAuth flow
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const initiateGoogleSheetsAuth = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      logger.warn('[GoogleSheetsController] User ID not found in request');
      return res.status(401).json({ message: 'Unauthorized' });
    }

    logger.info('[GoogleSheetsController] Initiating Google Sheets OAuth', { userId });

    const authUrl = sheetsOAuthService.getAuthUrl(userId, req);

    res.json({
      authUrl,
      message: 'Redirect user to this URL to authorize Google Sheets access',
    });
  } catch (error) {
    logger.error('[GoogleSheetsController] Error initiating Google Sheets auth', {
      error: error.message,
      stack: error.stack,
    });
    res.status(500).json({
      message: error.message || 'Failed to initiate Google Sheets authentication',
    });
  }
};

/**
 * Handle OAuth callback from Google
 * Uses the unified Google OAuth callback handler
 */
const handleGoogleSheetsOAuthCallback = createGoogleOAuthCallback({
  integrationType: 'sheets',
  oauthService: sheetsOAuthService,
  integrationService: googleSheetsService,
});

/**
 * Get list of Google Sheets integrations for the user
 * Auto-disconnects expired integrations
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const listGoogleSheetsIntegrations = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const integrations = await googleSheetsService.listIntegrations(userId);

    // Filter out expired integrations and auto-disconnect them
    const validIntegrations = [];
    for (const int of integrations) {
      const expiryCheck = await googleSheetsService.resolveTokenExpiry(int);
      if (expiryCheck.isExpired) {
        logger.info('[GoogleSheetsController] Auto-disconnecting expired integration', {
          integrationId: int._id,
          userId,
        });
        await googleSheetsService.disconnectIntegration(int._id);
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
        spreadsheetName: int.config.selectedSpreadsheet?.name,
        worksheetName: int.config.selectedSpreadsheet?.worksheet,
      })),
    });
  } catch (error) {
    logger.error('[GoogleSheetsController] Error listing Google Sheets integrations', {
      error: error.message,
    });
    res.status(500).json({
      message: 'Failed to list Google Sheets integrations',
    });
  }
};

/**
 * Get status of a Google Sheets integration
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const getGoogleSheetsStatus = async (req, res) => {
  try {
    const userId = req.user?.id;
    const { id } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const status = await googleSheetsService.getIntegrationStatus(id);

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
        selectedSpreadsheet: status.integration.config.selectedSpreadsheet || null,
      },
      isExpired: status.isExpired,
      canRefresh: status.canRefresh,
    });
  } catch (error) {
    logger.error('[GoogleSheetsController] Error getting Google Sheets status', {
      error: error.message,
    });
    res.status(500).json({
      message: 'Failed to get Google Sheets status',
    });
  }
};

/**
 * Disconnect Google Sheets integration
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const disconnectGoogleSheets = async (req, res) => {
  try {
    const userId = req.user?.id;
    const { id } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const status = await googleSheetsService.getIntegrationStatus(id);
    if (status.integration.user.toString() !== userId) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    await googleSheetsService.disconnectIntegration(id);

    res.json({
      message: 'Google Sheets integration disconnected successfully',
    });
  } catch (error) {
    logger.error('[GoogleSheetsController] Error disconnecting Google Sheets', {
      error: error.message,
    });
    res.status(500).json({
      message: 'Failed to disconnect Google Sheets integration',
    });
  }
};

/**
 * List user's spreadsheets
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const listSpreadsheets = async (req, res) => {
  try {
    const userId = req.user?.id;
    const { id } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Verify ownership and check token expiry
    const status = await googleSheetsService.getIntegrationStatus(id);
    if (status.integration.user.toString() !== userId) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    // Check if token has expired (5-minute window)
    if (status.isExpired) {
      logger.warn('[GoogleSheetsController] Sheets token expired, rejecting spreadsheets list', {
        userId,
        integrationId: id,
      });
      return res.status(401).json({
        error: 'Token expired',
        code: 'TOKEN_EXPIRED',
        message: 'Google Sheets authorization expired. Please reconnect your account.',
        expiredAt: new Date(status.expiryCheck?.expiresAt),
      });
    }

    const spreadsheets = await googleSheetsService.listSpreadsheets(id);

    res.json({
      spreadsheets,
    });
  } catch (error) {
    logger.error('[GoogleSheetsController] Error listing spreadsheets', {
      error: error.message,
      stack: error.stack,
    });
    res.status(500).json({
      message: 'Failed to list spreadsheets',
    });
  }
};

/**
 * Get spreadsheet data
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const getSpreadsheetData = async (req, res) => {
  try {
    const userId = req.user?.id;
    const { id, spreadsheetId } = req.params;
    const { range } = req.query;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Verify ownership and check token expiry
    const status = await googleSheetsService.getIntegrationStatus(id);
    if (status.integration.user.toString() !== userId) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    // Check if token has expired
    if (status.isExpired) {
      logger.warn('[GoogleSheetsController] Sheets token expired, rejecting get data request', {
        userId,
        integrationId: id,
      });
      return res.status(401).json({
        error: 'Token expired',
        code: 'TOKEN_EXPIRED',
        message: 'Google Sheets authorization expired. Please reconnect your account.',
        expiredAt: new Date(status.expiryCheck?.expiresAt),
      });
    }

    const data = await googleSheetsService.getSpreadsheetData(id, spreadsheetId, range);

    res.json(data);
  } catch (error) {
    logger.error('[GoogleSheetsController] Error getting spreadsheet data', {
      error: error.message,
    });
    res.status(500).json({
      message: 'Failed to get spreadsheet data',
    });
  }
};

/**
 * Get spreadsheet metadata
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const getSpreadsheetMetadata = async (req, res) => {
  try {
    const userId = req.user?.id;
    const { id, spreadsheetId } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Verify ownership and check token expiry
    const status = await googleSheetsService.getIntegrationStatus(id);
    if (status.integration.user.toString() !== userId) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    // Check if token has expired
    if (status.isExpired) {
      logger.warn('[GoogleSheetsController] Sheets token expired, rejecting get metadata request', {
        userId,
        integrationId: id,
      });
      return res.status(401).json({
        error: 'Token expired',
        code: 'TOKEN_EXPIRED',
        message: 'Google Sheets authorization expired. Please reconnect your account.',
        expiredAt: new Date(status.expiryCheck?.expiresAt),
      });
    }

    const metadata = await googleSheetsService.getSpreadsheetMetadata(id, spreadsheetId);

    res.json(metadata);
  } catch (error) {
    logger.error('[GoogleSheetsController] Error getting spreadsheet metadata', {
      error: error.message,
      stack: error.stack,
    });
    res.status(500).json({
      message: error.message || 'Failed to get spreadsheet metadata',
    });
  }
};

/**
 * Update integration with selected spreadsheet and worksheet
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const updateSpreadsheetSelection = async (req, res) => {
  try {
    const userId = req.user?.id;
    const { id } = req.params;
    const { spreadsheetId, spreadsheetName, worksheetName } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!spreadsheetId || !spreadsheetName || !worksheetName) {
      return res.status(400).json({
        message: 'Missing required fields: spreadsheetId, spreadsheetName, worksheetName',
      });
    }

    // Verify ownership and check token expiry
    const status = await googleSheetsService.getIntegrationStatus(id);
    if (status.integration.user.toString() !== userId) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    // Check if token has expired
    if (status.isExpired) {
      logger.warn(
        '[GoogleSheetsController] Sheets token expired, rejecting update selection request',
        {
          userId,
          integrationId: id,
        },
      );
      return res.status(401).json({
        error: 'Token expired',
        code: 'TOKEN_EXPIRED',
        message: 'Google Sheets authorization expired. Please reconnect your account.',
        expiredAt: new Date(status.expiryCheck?.expiresAt),
      });
    }

    const integration = await googleSheetsService.updateIntegrationSelection(id, {
      spreadsheetId,
      spreadsheetName,
      worksheetName,
    });

    res.json({
      message: 'Spreadsheet selection updated successfully',
      integration: {
        id: integration._id,
        name: integration.name,
        status: integration.status,
        selectedSpreadsheet: integration.config.selectedSpreadsheet,
      },
    });
  } catch (error) {
    logger.error('[GoogleSheetsController] Error updating spreadsheet selection', {
      error: error.message,
      stack: error.stack,
    });
    res.status(500).json({
      message: error.message || 'Failed to update spreadsheet selection',
    });
  }
};

/**
 * Query Google Sheets with natural language
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const queryGoogleSheets = async (req, res) => {
  /** Backstop above the service's 120s budget, below the client's own request timeout */
  const controllerTimeoutMs = 123000;
  let timeoutHandle;

  try {
    // Set up controller-level timeout
    timeoutHandle = setTimeout(() => {
      logger.warn('[GoogleSheetsController] Query request timeout', {
        userId: req.user?.id,
        integrationId: req.params.id,
      });

      if (!res.headersSent) {
        res.status(504).json({
          message:
            'Sheets query timeout - the request took too long to complete. Please try again.',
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
      status = await googleSheetsService.getIntegrationStatus(id);
    } catch (statusError) {
      clearTimeout(timeoutHandle);
      logger.error('[GoogleSheetsController] Failed to get integration status', {
        integrationId: id,
        error: statusError.message,
      });
      return res.status(500).json({
        message: 'Failed to verify Google Sheets integration. Please reconnect.',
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
      logger.warn('[GoogleSheetsController] Sheets token expired, rejecting query', {
        userId,
        integrationId: id,
        reason: status.expiryCheck?.reason,
      });
      return res.status(401).json({
        error: 'Token expired',
        code: 'TOKEN_EXPIRED',
        message: 'Google Sheets authorization expired. Please reconnect your account.',
        expiredAt: new Date(status.expiryCheck?.expiresAt),
      });
    }

    logger.info('[GoogleSheetsController] Querying Google Sheets', {
      userId,
      integrationId: id,
      query,
    });

    // Service handles getting Azure OpenAI config internally
    let results;
    try {
      results = await googleSheetsService.querySpreadsheetWithLLM(id, query, req);
    } catch (queryError) {
      clearTimeout(timeoutHandle);

      // Distinguish between different error types
      if (queryError.message.includes('timed out')) {
        logger.warn('[GoogleSheetsController] Sheets query timed out', {
          integrationId: id,
          error: queryError.message,
        });
        return res.status(504).json({
          message:
            'Sheets query took too long to complete. Please try with a simpler query or try again later.',
          code: 'QUERY_TIMEOUT',
        });
      }

      if (
        queryError.message.includes('authorization expired') ||
        queryError.message.includes('invalid_grant')
      ) {
        logger.warn('[GoogleSheetsController] Sheets token expired during query', {
          integrationId: id,
          error: queryError.message,
        });
        return res.status(401).json({
          error: 'Token expired',
          code: 'TOKEN_EXPIRED',
          message: 'Google Sheets authorization expired. Please reconnect your account.',
        });
      }

      logger.error('[GoogleSheetsController] Error querying Google Sheets', {
        error: queryError.message,
        stack: queryError.stack,
      });
      return res.status(500).json({
        message: queryError.message || 'Failed to query Google Sheets',
        code: 'QUERY_ERROR',
      });
    }

    clearTimeout(timeoutHandle);
    res.json({
      message: 'Google Sheets query completed successfully',
      results: {
        answer: results.answer,
      },
    });
  } catch (error) {
    clearTimeout(timeoutHandle);
    logger.error('[GoogleSheetsController] Error querying Google Sheets', {
      error: error.message,
      stack: error.stack,
    });
    res.status(500).json({
      message: error.message || 'Failed to query Google Sheets',
      code: 'INTERNAL_ERROR',
    });
  }
};

/**
 * Query Google Sheets with SSE real-time progress updates
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const queryGoogleSheetsSSE = async (req, res) => {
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
      status = await googleSheetsService.getIntegrationStatus(id);
    } catch {
      const errorData = {
        error: 'Failed to verify Google Sheets integration',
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
        error: 'Google Sheets authorization expired',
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
        logger.error('[GoogleSheetsController SSE] Error writing progress', {
          error: writeError.message,
        });
      }
    };

    logger.info('[GoogleSheetsController SSE] Starting Sheets query with progress', {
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
    const results = await googleSheetsService.querySpreadsheetWithLLM(id, query, req, sendProgress);

    // Send final result
    res.write(`data: ${JSON.stringify({ complete: true, results })}\n\n`);
    res.end();
  } catch (error) {
    logger.error('[GoogleSheetsController SSE] Error in SSE query', {
      error: error.message,
      stack: error.stack,
    });

    const errorData = {
      complete: true, // Signal completion even on error
      error: error.message || 'Failed to query Google Sheets',
      code: 'QUERY_ERROR',
    };

    try {
      res.write(`data: ${JSON.stringify(errorData)}\n\n`);
      res.end();
    } catch (writeError) {
      // Connection might be closed
      logger.error('[GoogleSheetsController SSE] Failed to send error', {
        error: writeError.message,
      });
    }
  } finally {
    stopKeepalive();
  }
};

module.exports = {
  initiateGoogleSheetsAuth,
  handleGoogleSheetsOAuthCallback,
  listGoogleSheetsIntegrations,
  getGoogleSheetsStatus,
  disconnectGoogleSheets,
  listSpreadsheets,
  getSpreadsheetData,
  getSpreadsheetMetadata,
  updateSpreadsheetSelection,
  queryGoogleSheets,
  queryGoogleSheetsSSE,
};
