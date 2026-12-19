const { logger } = require('@librechat/data-schemas');
const { getIntegrationsByUserId } = require('~/models');

/**
 * List all integrations for the current user
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const listUserIntegrations = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      logger.warn('[IntegrationsController] User ID not found in request');
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Use layered method instead of direct DB call
    const integrations = await getIntegrationsByUserId(userId);

    // Only display fields: `config` holds the Google access and refresh tokens
    res.status(200).json({
      integrations: integrations.map((integration) => ({
        id: integration._id,
        name: integration.name,
        type: integration.type,
        status: integration.status,
        userEmail: integration.config?.userEmail,
        channelTitle: integration.config?.channelTitle,
        channelId: integration.config?.channelId,
        spreadsheetName: integration.config?.selectedSpreadsheet?.name,
        worksheetName: integration.config?.selectedSpreadsheet?.worksheet,
        lastSyncedAt: integration.metadata?.lastSyncedAt,
        createdAt: integration.createdAt,
        updatedAt: integration.updatedAt,
      })),
    });
  } catch (error) {
    logger.error('[IntegrationsController] Error listing integrations', {
      error: error.message,
    });
    res.status(500).json({
      message: error.message || 'Failed to list integrations',
    });
  }
};

module.exports = {
  // General
  listUserIntegrations,

  // Future integrations can be added here:
  // ...airtableController,
  // ...notionController,
  // ...salesforceController,
};
