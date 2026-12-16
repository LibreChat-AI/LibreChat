const {
  isLeader,
  createProviders,
  createRedeliverer,
  createProxyAwareFetch,
} = require('@librechat/api');
const { getAppConfig } = require('~/server/services/Config/app');

// Thin wiring over the TypeScript implementation in packages/api: the job that asks the event
// provider to send again what the webhook failed to take. The server starts it and stops it
// on shutdown.
module.exports = createRedeliverer({
  getAppConfig,
  env: process.env,
  providers: createProviders({ fetch: createProxyAwareFetch() }),
  leads: isLeader,
});
