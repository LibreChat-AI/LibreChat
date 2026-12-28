const mongoose = require('mongoose');
const {
  createSlackWorkspaceAdminHandlers,
  createSlackChannelNamer,
  createSlackPermalinker,
  createSlackWorkspaceSettingsReader,
  createSlackWorkspaceAdminGuard,
  createProxyAwareFetch,
} = require('@librechat/api');
const {
  logger,
  createSlackRouteStorage,
  createSlackWorkspaceStorage,
  createChannelIdentityStorage,
} = require('@librechat/data-schemas');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const { getAppConfig } = require('./Config');
const db = require('~/models');

const storage = createSlackWorkspaceStorage(mongoose);
const readSettings = createSlackWorkspaceSettingsReader({
  storage,
  readAppConfig: getAppConfig,
  publicBaseUrl: process.env.DOMAIN_SERVER || 'http://localhost:3080',
  clientBaseUrl: process.env.DOMAIN_CLIENT || process.env.DOMAIN_SERVER || 'http://localhost:3080',
});
const identities = createChannelIdentityStorage(mongoose);
const fetch = createProxyAwareFetch();

const handlers = createSlackWorkspaceAdminHandlers({
  storage,
  routes: createSlackRouteStorage(mongoose, async () => (await readSettings()).channels),
  channels: db,
  listLinks: (tenantId, userId) => identities.listChannelLinks(tenantId, userId),
  getAgentName: db.getAgentName,
  findAgentIdentity: db.findAgentIdentity,
  isPrincipalActive: db.isAgentTriggerPrincipalActive,
  canManage: createSlackWorkspaceAdminGuard({
    findUser: (id) => db.findUser({ _id: id }),
    isPrincipalActive: db.isAgentTriggerPrincipalActive,
    hasCapability,
  }),
  readSettings,
  fetch,
  logError: (metadata) => logger.error('[SlackWorkspaceAdmin] Operation failed', metadata),
});

module.exports = {
  ...handlers,
  channelName: createSlackChannelNamer({ storage, readSettings, fetch }),
  permalink: createSlackPermalinker({ storage, readSettings, fetch }),
};
