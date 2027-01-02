const { logger } = require('@librechat/data-schemas');
const { listAvailableTools, sendSafeError } = require('@librechat/api');
const { getCachedTools, setCachedTools } = require('~/server/services/Config');
const { availableTools, toolkits } = require('~/app/clients/tools');
const { getAppConfig } = require('~/server/services/Config');

const getAvailableTools = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      logger.warn('[getAvailableTools] User ID not found in request');
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const appConfig =
      req.config ??
      (await getAppConfig({
        role: req.user?.role,
        userId: req.user?.id,
        tenantId: req.user?.tenantId,
      }));

    let toolDefinitions = await getCachedTools();

    if (toolDefinitions == null && appConfig?.availableTools != null) {
      logger.warn('[getAvailableTools] Tool cache was empty, re-initializing from app config');
      await setCachedTools(appConfig.availableTools);
      toolDefinitions = appConfig.availableTools;
    }

    const toolsOutput = listAvailableTools({
      manifest: availableTools,
      toolkits,
      toolDefinitions,
      githubCompare: appConfig?.githubCompare,
      filteredTools: appConfig?.filteredTools,
      includedTools: appConfig?.includedTools,
    });

    res.status(200).json(toolsOutput);
  } catch (error) {
    sendSafeError(res, error, 'Failed to retrieve available tools', {
      log: '[getAvailableTools]',
    });
  }
};

module.exports = {
  getAvailableTools,
};
