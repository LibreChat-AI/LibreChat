const mongoose = require('mongoose');
const {
  isAuditFailClosed,
  createProxyAwareFetch,
  createAdminConnectionHandlers,
} = require('@librechat/api');
const { createConnections } = require('@librechat/data-schemas');
const db = require('~/models');

// Thin wiring over the TypeScript implementation in packages/api: the installs of the
// operator's apps (GitHub, Linear) bound to the caller's tenant. One set of handlers serves
// both mounts, `/api/admin/events` and `/api/agents/events/setup`, so the app's tokens are
// held once.
module.exports = createAdminConnectionHandlers({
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
  // A token connection is withdrawn; the reconcile job removes it with its webhooks.
  withdraw: (connection) => require('./tokens').withdraw(connection),
});
