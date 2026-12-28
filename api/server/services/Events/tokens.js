const mongoose = require('mongoose');
const {
  createWatches,
  createConnections,
  createIntegrationAccounts,
  createSubscriptions,
} = require('@librechat/data-schemas');
const {
  isLeader,
  createProviders,
  createTokenStore,
  createTokenUpkeep,
  createTokenHandlers,
  createProxyAwareFetch,
  createTokenReconciler,
  createAccountRemoval,
} = require('@librechat/api');

const { events: integrations, service } = require('~/server/services/Integrations');

const getAppConfig = (options) => require('~/server/services/Config/app').getAppConfig(options);
const connections = createConnections(mongoose);
const tokens = createTokenStore({
  connections,
  subscriptions: createSubscriptions(mongoose),
  watches: createWatches(mongoose),
  forget: (connection) => require('./sharing').forget(connection),
  integration: integrations.forConnection,
  env: process.env,
});
const providers = createProviders({ fetch: createProxyAwareFetch(), tokens });

// Thin wiring over the TypeScript implementation in packages/api: GitHub token connections,
// each someone's own token whose repository and organization webhooks the deployment makes.
// Requests only record what is wanted; the one leader-only reconcile job applies it.
const reconciler = createTokenReconciler({
  getAppConfig,
  env: process.env,
  providers,
  pending: connections.pending,
  withdrawn: connections.withdrawn,
  finish: tokens.finish,
  leads: isLeader,
  recover: (limit) => removal.recover(limit),
});

const handlers = createTokenHandlers({
  connections,
  integrationToken: integrations.token,
  getAppConfig,
  env: process.env,
  providers,
  // Lazy: the sharing service loads the permission service, which the handlers need only per request.
  sharing: {
    welcome: (connection) => require('./sharing').welcome(connection),
    describe: (listed, user) => require('./sharing').describe(listed, user),
  },
  nudge: reconciler.nudge,
});

const removal = createAccountRemoval({
  getAppConfig,
  env: process.env,
  accounts: createIntegrationAccounts(mongoose),
  service,
  connections,
  sweep: handlers.sweep,
  forget: tokens.finish,
});

const upkeep = createTokenUpkeep({
  getAppConfig,
  env: process.env,
  providers,
  bump: connections.bump,
  nudge: reconciler.nudge,
});

module.exports = {
  create: handlers.create,
  remove: handlers.remove,
  withdraw: handlers.withdraw,
  removal,
  upkeep,
  reconciler,
};
