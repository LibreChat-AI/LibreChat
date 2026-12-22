const mongoose = require('mongoose');
const { createIntegrationAccounts } = require('@librechat/data-schemas');
const {
  createProxyAwareFetch,
  createIntegrationEventTokens,
  createIntegrationServiceFromEnv,
} = require('@librechat/api');
const db = require('~/models');

// One integration service per process, shared by its routes and the features that read its
// accounts, so a token refresh claimed by one is seen by the others.
const accounts = createIntegrationAccounts(mongoose);
const service = createIntegrationServiceFromEnv({
  accounts,
  store: db,
  fetchFn: createProxyAwareFetch(),
  env: process.env,
});

const getAppConfig = (options) => require('~/server/services/Config/app').getAppConfig(options);
/** The tokens GitHub event connections backed by an integration account ask GitHub with. */
const events = createIntegrationEventTokens({ service, getAppConfig, env: process.env });

module.exports = { service, events };
