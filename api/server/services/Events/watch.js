const mongoose = require('mongoose');
const {
  createWatches,
  createConnections,
  createSubscriptions,
} = require('@librechat/data-schemas');
const {
  createProviders,
  createTokenStore,
  createWatchToolHost,
  createProxyAwareFetch,
} = require('@librechat/api');
const { events: integrations } = require('~/server/services/Integrations');
const { getAppConfig } = require('~/server/services/Config');

// Thin wiring over the TypeScript implementation in packages/api: the `watch` and `unwatch`
// tools a conversation's agent is offered when its owner's subscription allows following.
module.exports = createWatchToolHost({
  getAppConfig,
  env: process.env,
  subscriptions: createSubscriptions(mongoose),
  connections: createConnections(mongoose),
  watches: createWatches(mongoose),
  // Token connections are asked with their own token: a watch through one must be covered by
  // one of its webhooks.
  providers: createProviders({
    fetch: createProxyAwareFetch(),
    tokens: createTokenStore({
      integration: integrations.forConnection,
      connections: createConnections(mongoose),
      subscriptions: createSubscriptions(mongoose),
      watches: createWatches(mongoose),
      env: process.env,
    }),
  }),
  usable: (connection, user) => require('./sharing').usable(connection, user),
});
