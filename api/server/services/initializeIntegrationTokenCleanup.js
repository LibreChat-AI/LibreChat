const { logger } = require('@librechat/data-schemas');
const TokenExpiryCleanupService = require('./Integrations/TokenExpiryCleanupService');

/**
 * Initialize token expiry cleanup service for Google integrations
 */
const initializeIntegrationTokenCleanup = async () => {
  try {
    const db = require('~/models');
    const cleanupService = new TokenExpiryCleanupService(
      db,
      process.env.CLEANUP_JOB_INTERVAL_MINUTES
        ? Number(process.env.CLEANUP_JOB_INTERVAL_MINUTES)
        : 1, // Default: run every 1 minute for testing
    );
    cleanupService.startCleanupJob();
    logger.info('Token expiry cleanup service started successfully');
  } catch (error) {
    logger.warn('Failed to start token expiry cleanup service:', error.message);
  }
};

module.exports = initializeIntegrationTokenCleanup;
