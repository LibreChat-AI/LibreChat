const mongoose = require('mongoose');
const { createGenerationFenceStorage } = require('@librechat/data-schemas');
const {
  createApiGenerationStorage,
  createStreamServices,
  GenerationJobManager,
} = require('@librechat/api');
const methods = require('~/models');
const { getAppConfig } = require('./Config');

module.exports = (appConfig) =>
  GenerationJobManager.configure(
    createApiGenerationStorage({
      streams: createStreamServices(),
      fence: createGenerationFenceStorage(mongoose),
      methods,
      config: () => getAppConfig({ baseOnly: true }),
      appConfig,
      keepCompleted: process.env.STREAM_KEEP_COMPLETED_JOBS,
    }),
  );
