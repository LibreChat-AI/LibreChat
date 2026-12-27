const mongoose = require('mongoose');
const { createSlackWorkspaceRuntime, createProxyAwareFetch } = require('@librechat/api');
const {
  createDiscordBrowserSessionStorage,
  createSlackWorkspaceStorage,
  createSlackRouteStorage,
  logger,
} = require('@librechat/data-schemas');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const { getAppConfig } = require('~/server/services/Config');
const { pulse } = require('~/server/services/SlackHealth');
const db = require('~/models');

module.exports = createSlackWorkspaceRuntime({
  storage: createSlackWorkspaceStorage(mongoose),
  audit: { ...db, logger },
  browserSessions: createDiscordBrowserSessionStorage(mongoose),
  sessionSecret: process.env.JWT_SECRET,
  readAppConfig: getAppConfig,
  findUser: (id) => db.findUser({ _id: id }),
  isPrincipalActive: db.isAgentTriggerPrincipalActive,
  hasCapability,
  publicBaseUrl: process.env.DOMAIN_SERVER || 'http://localhost:3080',
  clientBaseUrl: process.env.DOMAIN_CLIENT || process.env.DOMAIN_SERVER || 'http://localhost:3080',
  fetch: createProxyAwareFetch(),
  routed: createSlackRouteStorage(mongoose).routedWorkspaces,
  gatewaySeen: () => pulse.seen(),
  gatewayReadsTenantAddresses: () => pulse.readsTenantAddresses(),
  logError: (metadata) => logger.error('[SlackWorkspaces] Operation failed', metadata),
});
