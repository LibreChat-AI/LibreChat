const mongoose = require('mongoose');
const {
  createMethods,
  createFixedScheduleHold,
  createToolFavoriteMethods,
  createPostgresFavoriteBackend,
} = require('@librechat/data-schemas');
const {
  getRunSecrets,
  matchModelName,
  findMatchingPattern,
  isDeploymentSkillId,
  isSharedLinksEnabled,
  GenerationJobManager,
  createMessageBudgetReader,
  createPausedMemoryCleaner,
  createFavoriteRuntime,
  createRunChargeSwitch,
  getPersistenceConfig,
  createChannelStorageConfigReader,
} = require('@librechat/api');
const getLogStores = require('~/cache/getLogStores');

const messageBudget = createMessageBudgetReader();
const channelStorageConfig = createChannelStorageConfigReader();
const fixedScheduleWrites = {
  claimFixedScheduleWrite: createFixedScheduleHold(mongoose).claim,
};

const favorites = createFavoriteRuntime(
  createToolFavoriteMethods(mongoose),
  process.env,
  createPostgresFavoriteBackend,
);

/** Who writes what a run costs: this process, or the web process for a separate run process. */
const runCharges = createRunChargeSwitch();

const methods = createMethods(mongoose, {
  ...fixedScheduleWrites,
  toolFavorites: favorites.methods,
  matchModelName,
  findMatchingPattern,
  isExternalSkillId: isDeploymentSkillId,
  getCache: getLogStores,
  getChannelStorageConfig: channelStorageConfig.getConfig,
  cleanPausedMemory: createPausedMemoryCleaner(GenerationJobManager),
  getMCPAppMessageBudget: messageBudget.getBudget,
  allowSharedLinks: isSharedLinksEnabled(),
  getRemoteKeyReader: () => getRunSecrets()?.key,
  getRemoteCharges: runCharges.charges,
});

const seedDatabase = async () => {
  await methods.initializeRoles();
  await methods.seedDefaultRoles();
  await methods.ensureDefaultCategories();
  await methods.seedSystemGrants();
};

module.exports = {
  ...methods,
  runCharges,
  fixedScheduleWrites,
  initializeFavorites: (config) => favorites.initialize(getPersistenceConfig(config)),
  closeFavorites: favorites.close,
  initializeMessageBudget: messageBudget.initialize,
  initializeChannelStorageConfig: channelStorageConfig.initialize,
  seedDatabase,
};
