const mongoose = require('mongoose');
const {
  createWatches,
  createConnections,
  createSubscriptions,
} = require('@librechat/data-schemas');
const {
  createProviders,
  createTokenStore,
  createProxyAwareFetch,
  GenerationJobManager,
} = require('@librechat/api');
const { events: integrations } = require('~/server/services/Integrations');
const { getAppConfig } = require('~/server/services/Config/app');
const { getConvo, findRolesByNames } = require('~/models');
const people = require('./people');
const sharing = require('./sharing');
const tokens = require('./tokens');

const watches = createWatches(mongoose);
const connections = createConnections(mongoose);
const subscriptions = createSubscriptions(mongoose);

// Thin wiring over the TypeScript implementation in packages/api: what the `subscribe` tools of
// an agent need.
module.exports = {
  getAppConfig,
  env: process.env,
  people,
  watches,
  connections,
  subscriptions,
  providers: createProviders({
    fetch: createProxyAwareFetch(),
    tokens: createTokenStore({
      integration: integrations.forConnection,
      connections,
      subscriptions,
      watches,
      env: process.env,
    }),
  }),
  usable: sharing.usable,
  changed: tokens.upkeep.changed,
  grants: () => require('./subject').service,
  jobs: GenerationJobManager,
  getConvo,
  findRolesByNames,
  clientUrl: process.env.DOMAIN_CLIENT,
};
