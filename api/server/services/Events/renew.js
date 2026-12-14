const mongoose = require('mongoose');
const { createConnections } = require('@librechat/data-schemas');
const {
  isLeader,
  createProviders,
  createRenewer,
  createProxyAwareFetch,
} = require('@librechat/api');
const { getAppConfig } = require('~/server/services/Config/app');

// Thin wiring over the TypeScript implementation in packages/api: the job that keeps the
// tokens of installs that act as an app current. The server starts it and stops it on shutdown.
module.exports = createRenewer({
  getAppConfig,
  env: process.env,
  providers: createProviders({
    fetch: createProxyAwareFetch(),
    credentials: createConnections(mongoose),
  }),
  leads: isLeader,
});
