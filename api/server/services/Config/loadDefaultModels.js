const {
  createDefaultModelsLoader,
  fetchModels,
  mergeHeaders,
  getAnthropicModels,
  getBedrockModels,
  getAppConfigOptionsFromUser,
  getOpenAIModels,
  getGoogleModels,
} = require('@librechat/api');
const { getAppConfig } = require('./app');

module.exports = createDefaultModelsLoader({
  getAppConfig,
  fetchModels,
  mergeHeaders,
  getAnthropicModels,
  getBedrockModels,
  getAppConfigOptionsFromUser,
  getOpenAIModels,
  getGoogleModels,
});
