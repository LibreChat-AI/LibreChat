const mongoose = require('mongoose');
const {
  createSlackDispatchHandlers,
  createSlackDirectory,
  createSlackWorkspaceHomeHandlers,
  createSlackWorkspaceSettingsReader,
  createProxyAwareFetch,
} = require('@librechat/api');
const {
  logger,
  createSlackWorkspaceStorage,
  createSlackRouteStorage,
  createSlackDispatchStorage,
  createSlackUserPreferenceStorage,
  createSlackHomeStorage,
} = require('@librechat/data-schemas');
const db = require('~/models');
const { pulse, markEvent } = require('./SlackHealth');
const { getAppConfig } = require('./Config');
const { authority } = require('./ChannelAuthority');

const workspaces = createSlackWorkspaceStorage(mongoose);
const routes = createSlackRouteStorage(mongoose);
const preferences = createSlackUserPreferenceStorage(mongoose);
const homeStorage = createSlackHomeStorage(mongoose);
const readSettings = createSlackWorkspaceSettingsReader({
  storage: workspaces,
  readAppConfig: getAppConfig,
  publicBaseUrl: process.env.DOMAIN_SERVER || 'http://localhost:3080',
  clientBaseUrl: process.env.DOMAIN_CLIENT || process.env.DOMAIN_SERVER || 'http://localhost:3080',
});

const directory = createSlackDirectory(db);
const dispatch = createSlackDispatchHandlers({
  ...directory,
  readSettings,
  workspaces,
  routes,
  preferences,
  authority,
  dispatch: createSlackDispatchStorage(mongoose, async () => (await readSettings()).channels),
  channels: db,
  serviceToken: () => process.env.CHANNEL_SERVICE_TOKEN,
  fetch: createProxyAwareFetch(),
  pulse,
  markEvent,
  logError: (metadata) => logger.error('[SlackDispatch] Operation failed', metadata),
});

const home = createSlackWorkspaceHomeHandlers({
  ...directory,
  readSettings,
  workspaces,
  routes,
  preferences,
  home: homeStorage,
  resolveWorkspaceActor: authority.resolveWorkspaceActor,
  canViewAgent: authority.canViewAgent,
  getAgent: (id) => db.getAgent({ id }, undefined, { primary: true }),
  serviceToken: () => process.env.CHANNEL_SERVICE_TOKEN,
  publicBaseUrl: process.env.DOMAIN_CLIENT || 'http://localhost:3080',
  logError: (metadata) => logger.error('[SlackHome] Operation failed', metadata),
});

module.exports = {
  ...dispatch,
  home: home.home,
  switchAgent: home.switchAgent,
};
