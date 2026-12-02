const mongoose = require('mongoose');
const {
  isAuditFailClosed,
  createProxyAwareFetch,
  createSourceHandlers,
} = require('@librechat/api');
const { createConnections } = require('@librechat/data-schemas');
const db = require('~/models');

// Thin wiring over the TypeScript implementation in packages/api: the tenant's webhook
// sources, each a connection with its own address and secret.
module.exports = createSourceHandlers({
  connections: createConnections(mongoose),
  getAppConfig: () => require('~/server/services/Config/app').getAppConfig(),
  env: process.env,
  fetch: createProxyAwareFetch(),
  recordAuditEntry: db.recordAuditEntry,
  auditFailClosed: isAuditFailClosed(),
  // Lazy: the sharing service loads the permission service, which the handlers need only per request.
  sharing: {
    welcome: (connection) => require('./sharing').welcome(connection),
    forget: (connection) => require('./sharing').forget(connection),
    describe: (connections, user) => require('./sharing').describe(connections, user),
  },
});
