const { Types } = require('mongoose');
const { logger } = require('@librechat/data-schemas');
const { createArtifactStore, createPluginLibrary } = require('@librechat/api');
const { findAccessibleResources } = require('~/server/services/PermissionService');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { getFileStrategy } = require('~/server/utils/getFileStrategy');
const { getAppConfig } = require('~/server/services/Config');
const db = require('~/models');

/** What this process reads of the plugins people added. */
module.exports = createPluginLibrary({
  db,
  logger,
  findAccessibleResources,
  getRoleByName: db.getRoleByName,
  toId: (id) => new Types.ObjectId(id),
  loadConfig: () => getAppConfig({ baseOnly: true }),
  store: createArtifactStore({ getFileStrategy, getStrategyFunctions }),
});
