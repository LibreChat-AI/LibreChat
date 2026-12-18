const { getAvailableEndpointsConfig } = require('@librechat/api');
const { getEndpointsConfig, loadConfigModels } = require('~/server/services/Config');

async function endpointController(req, res) {
  const endpointsConfig = await getAvailableEndpointsConfig(req, {
    getEndpointsConfig,
    loadConfigModels,
  });
  res.send(JSON.stringify(endpointsConfig));
}

module.exports = endpointController;
