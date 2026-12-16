const { logger } = require('@librechat/data-schemas');
const { escapeHtmlAttribute } = require('@librechat/api');

/**
 * Revoke Google OAuth tokens by calling Google's revoke endpoint
 * @param {string} token - Access or refresh token to revoke
 * @returns {Promise<boolean>} True if revocation successful
 */
const revokeGoogleToken = async (token) => {
  try {
    if (!token) {
      return false;
    }

    const response = await fetch('https://oauth2.googleapis.com/revoke', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: `token=${token}`,
    });

    const success = response.ok || response.status === 200;
    if (success) {
      logger.info('[RevokeGoogleToken] Token revoked successfully');
    } else {
      logger.warn('[RevokeGoogleToken] Revocation returned non-200 status', {
        status: response.status,
      });
    }
    return success;
  } catch (error) {
    logger.error('[RevokeGoogleToken] Error revoking token', {
      error: error.message,
    });
    return false;
  }
};

/**
 * Generic Google OAuth callback handler
 * This handles OAuth callbacks for all Google integrations (Gmail, Sheets, Drive, etc.)
 *
 * @param {Object} config - Configuration object
 * @param {string} config.integrationType - Type of integration (e.g., 'gmail', 'sheets', 'drive')
 * @param {Object} config.oauthService - OAuth service with verifyState() and exchangeCodeForTokens() methods
 * @param {Object} config.integrationService - Integration service with getUserEmail() and createIntegration() methods
 * @returns {Function} Express middleware function
 */
const createGoogleOAuthCallback = ({ integrationType, oauthService, integrationService }) => {
  const logPrefix = `[${integrationType.charAt(0).toUpperCase() + integrationType.slice(1)}Controller]`;
  const messageType = `${integrationType.toUpperCase()}_OAUTH_SUCCESS`;

  return async (req, res) => {
    try {
      const { code, state, error } = req.query;

      if (error) {
        logger.error(`${logPrefix} OAuth error`, { error });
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
      const stateData = oauthService.verifyState(state, req);
      const userId = stateData.userId;

      logger.info(`${logPrefix} Processing OAuth callback`, { userId });

      const tokens = await oauthService.exchangeCodeForTokens(code, stateData.redirectUri);

      const userEmail = await integrationService.getUserEmail(tokens);

      const integration = await integrationService.createIntegration({
        userId,
        tokens,
        userEmail,
      });

      logger.info(`${logPrefix} Integration created successfully`, {
        integrationId: integration._id,
        userEmail,
      });

      // Build postMessage data with metadata from integration config
      const postMessageData = {
        type: messageType,
        integrationId: integration._id.toString(),
        userEmail,
      };

      // Add optional metadata fields if they exist (e.g., spreadsheetTitle for Sheets)
      if (integration.config?.spreadsheetTitle) {
        postMessageData.spreadsheetTitle = integration.config.spreadsheetTitle;
      }
      if (integration.config?.worksheetTitle) {
        postMessageData.worksheetTitle = integration.config.worksheetTitle;
      }

      const targetOrigin = oauthService.getClientOrigin(stateData.redirectUri);
      res.send(`
        <html>
          <body>
            <p>Authentication successful. You can close this window now.</p>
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
      logger.error(`${logPrefix} Error handling OAuth callback`, {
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
};

/**
 * Create a disconnect/logout handler for Google integrations
 * Revokes tokens at Google and removes them from the database
 *
 * @param {Object} config - Configuration object
 * @param {string} config.integrationType - Type of integration (e.g., 'gmail', 'sheets')
 * @param {Function} config.integrationModel - Mongoose model for integrations
 * @returns {Function} Express route handler
 */
const createGoogleDisconnectHandler = ({ integrationType, integrationModel }) => {
  const logPrefix = `[${integrationType.charAt(0).toUpperCase() + integrationType.slice(1)}Disconnect]`;

  return async (req, res) => {
    try {
      const { id } = req.params;
      const userId = req.user?._id;

      if (!userId) {
        return res.status(401).json({
          error: 'Unauthorized',
          message: 'User not authenticated',
        });
      }

      if (!id) {
        return res.status(400).json({
          error: 'Bad request',
          message: 'Integration ID is required',
        });
      }

      logger.info(`${logPrefix} Disconnecting integration`, {
        integrationId: id,
        userId,
      });

      // Find the integration
      const integration = await integrationModel.findOne({
        _id: id,
        user: userId,
      });

      if (!integration) {
        return res.status(404).json({
          error: 'Integration not found',
          message: 'The requested integration does not exist or does not belong to this user',
        });
      }

      // Revoke refresh token at Google
      if (integration.config?.refreshToken) {
        const revoked = await revokeGoogleToken(integration.config.refreshToken);
        logger.info(`${logPrefix} Token revocation attempt`, {
          integrationId: id,
          revoked,
        });
      }

      // Clear tokens and mark as inactive
      integration.config.accessToken = null;
      integration.config.refreshToken = null;
      integration.config.revokedAt = Date.now();
      integration.status = 'inactive';

      await integration.save();

      logger.info(`${logPrefix} Integration disconnected successfully`, {
        integrationId: id,
        revokedAt: new Date(integration.config.revokedAt),
      });

      res.json({
        success: true,
        message: `${integrationType.charAt(0).toUpperCase() + integrationType.slice(1)} integration disconnected successfully`,
        integrationId: id,
      });
    } catch (error) {
      logger.error(`${logPrefix} Error disconnecting integration`, {
        error: error.message,
        stack: error.stack,
      });
      res.status(500).json({
        error: 'Internal server error',
        message: error.message,
      });
    }
  };
};

module.exports = {
  createGoogleOAuthCallback,
  createGoogleDisconnectHandler,
  revokeGoogleToken,
};
