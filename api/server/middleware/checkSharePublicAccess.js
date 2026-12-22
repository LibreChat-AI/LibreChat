const { createSharePolicyMiddleware, getAppConfigOptionsFromUser } = require('@librechat/api');
const { getAppConfig } = require('~/server/services/Config');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const { getRoleByName, getListingById } = require('~/models');

module.exports = createSharePolicyMiddleware({
  getRoleByName,
  hasCapability,
  getListing: getListingById,
  loadConfig: (user) => getAppConfig(getAppConfigOptionsFromUser(user)),
});
