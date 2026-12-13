const mongoose = require('mongoose');
const { CacheKeys } = require('librechat-data-provider');
const {
  createDiscordManagementRuntime,
  createDiscordManagementSettingsReader,
  createDiscordDeploymentKeys,
  createProxyAwareFetch,
  standardCache,
} = require('@librechat/api');
const {
  createDiscordDirectoryStorage,
  createDiscordBindingStorage,
  createDiscordApplicationStorage,
  createDiscordGuildStorage,
  createDiscordInstallStorage,
  createDiscordBrowserSessionStorage,
  logger,
} = require('@librechat/data-schemas');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const { getAppConfig } = require('~/server/services/Config');
const db = require('~/models');

module.exports = createDiscordManagementRuntime({
  directory: createDiscordDirectoryStorage(mongoose),
  bindings: createDiscordBindingStorage(mongoose),
  access: db,
  applications: createDiscordApplicationStorage(mongoose),
  guilds: createDiscordGuildStorage(mongoose),
  states: createDiscordInstallStorage(mongoose),
  keys: createDiscordDeploymentKeys(process.env),
  browserSessions: createDiscordBrowserSessionStorage(mongoose),
  readSettings: createDiscordManagementSettingsReader({ readAppConfig: getAppConfig }),
  findUser: db.findUser,
  isPrincipalActive: db.isAgentTriggerPrincipalActive,
  hasCapability,
  sessionSecret: process.env.JWT_SECRET,
  link: require('./DiscordControl').link.callback,
  publicBaseUrl: process.env.DOMAIN_SERVER,
  clientBaseUrl: process.env.DOMAIN_CLIENT,
  fetch: createProxyAwareFetch(),
  cache: standardCache(CacheKeys.DISCORD_METADATA),
  logger,
});
