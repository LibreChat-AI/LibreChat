const { logger } = require('@librechat/data-schemas');
const { readStoredTokens } = require('./utils/tokenExpiry');

/**
 * Token Expiry Cleanup Service
 *
 * Runs periodically (via cron or interval) to revoke and remove tokens that have
 * exceeded the configured expiration window (set via GOOGLE_OAUTH_TOKEN_EXPIRY_MINUTES)
 *
 * This is a background cleanup job to ensure tokens are revoked at Google's side
 * even if the user doesn't explicitly log out
 */
class TokenExpiryCleanupService {
  /**
   * Initialize the cleanup service with the database methods
   * @param {Object} db - Methods from `~/models`; uses `findExpiredIntegrations`
   *   and `updateIntegrationById`
   * @param {number} cleanupIntervalMinutes - How often to run cleanup (default: 60 minutes)
   */
  constructor(db, cleanupIntervalMinutes = 1) {
    this.db = db;
    this.cleanupIntervalMinutes = cleanupIntervalMinutes;
    this.isRunning = false;
  }

  /**
   * Revoke a token with Google's revoke endpoint
   * @param {string} token - Access or refresh token
   * @returns {Promise<boolean>} Success status
   */
  async revokeTokenAtGoogle(token) {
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

      return response.ok || response.status === 200;
    } catch (error) {
      logger.error('[TokenExpiryCleanupService] Error revoking token at Google', {
        error: error.message,
      });
      return false;
    }
  }

  /**
   * Find all expired integrations and revoke their tokens
   * @returns {Promise<Object>} Cleanup results { processed, revoked, failed }
   */
  async cleanupExpiredTokens() {
    try {
      const now = Date.now();

      logger.info('[TokenExpiryCleanupService] Starting cleanup of expired tokens', {
        timestamp: new Date(now),
      });

      // Find all integrations that have passed their expiration window
      const expiredIntegrations = await this.db.findExpiredIntegrations(now);

      logger.info('[TokenExpiryCleanupService] Found expired integrations', {
        count: expiredIntegrations.length,
      });

      let processed = 0;
      let revoked = 0;
      let failed = 0;

      for (const integration of expiredIntegrations) {
        try {
          logger.info('[TokenExpiryCleanupService] Processing expired integration', {
            integrationId: integration._id,
            type: integration.type,
            userId: integration.user,
            expiredAt: new Date(integration.config.expiresAt),
          });

          // Attempt to revoke the refresh token at Google, flat (Gmail) or nested (Sheets, YouTube)
          const { refresh_token: refreshToken } = readStoredTokens(integration.config);
          if (refreshToken) {
            const revocationSuccess = await this.revokeTokenAtGoogle(refreshToken);

            if (revocationSuccess) {
              revoked++;
              logger.info('[TokenExpiryCleanupService] Successfully revoked token at Google', {
                integrationId: integration._id,
              });
            } else {
              logger.warn('[TokenExpiryCleanupService] Token revocation may have failed', {
                integrationId: integration._id,
              });
            }
          }

          // Clear sensitive data from the integration; dotted paths leave the rest of `config` intact
          await this.db.updateIntegrationById(integration._id, {
            'config.accessToken': null,
            'config.refreshToken': null,
            ...(integration.config?.tokens && {
              'config.tokens.access_token': null,
              'config.tokens.refresh_token': null,
            }),
            'config.revokedAt': now,
            status: 'inactive',
          });
          processed++;

          logger.info('[TokenExpiryCleanupService] Updated integration status to inactive', {
            integrationId: integration._id,
          });
        } catch (error) {
          failed++;
          logger.error('[TokenExpiryCleanupService] Error processing expired integration', {
            integrationId: integration._id,
            error: error.message,
          });
        }
      }

      logger.info('[TokenExpiryCleanupService] Cleanup completed', {
        processed,
        revoked,
        failed,
        totalExpired: expiredIntegrations.length,
      });

      return { processed, revoked, failed };
    } catch (error) {
      logger.error('[TokenExpiryCleanupService] Critical error in cleanup', {
        error: error.message,
        stack: error.stack,
      });
      return { processed: 0, revoked: 0, failed: -1 };
    }
  }

  /**
   * Start the periodic cleanup job
   * @returns {void}
   */
  startCleanupJob() {
    if (this.isRunning) {
      logger.warn('[TokenExpiryCleanupService] Cleanup job already running');
      return;
    }

    this.isRunning = true;
    const intervalMs = this.cleanupIntervalMinutes * 60 * 1000;

    logger.info('[TokenExpiryCleanupService] Starting periodic cleanup job', {
      intervalMinutes: this.cleanupIntervalMinutes,
    });

    // Run immediately on startup
    this.cleanupExpiredTokens();

    // Then run periodically
    this.intervalId = setInterval(() => {
      this.cleanupExpiredTokens();
    }, intervalMs);
    /* A background sweep must not keep the process alive on its own. */
    this.intervalId.unref();
  }

  /**
   * Stop the periodic cleanup job
   * @returns {void}
   */
  stopCleanupJob() {
    if (!this.isRunning) {
      logger.warn('[TokenExpiryCleanupService] Cleanup job is not running');
      return;
    }

    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }

    this.isRunning = false;
    logger.info('[TokenExpiryCleanupService] Cleanup job stopped');
  }
}

module.exports = TokenExpiryCleanupService;
