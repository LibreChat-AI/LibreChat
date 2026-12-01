const mongoose = require('mongoose');
const {
  createDiscordIngressRuntime,
  createDiscordManagementSettingsReader,
} = require('@librechat/api');
const {
  createDiscordApplicationLookup,
  createDiscordApplicationStorage,
  createDiscordBindingStorage,
  createDiscordGuildStorage,
  createDiscordInboxStorage,
} = require('@librechat/data-schemas');
const { getAppConfig } = require('~/server/services/Config');

module.exports = createDiscordIngressRuntime({
  applications: createDiscordApplicationStorage(mongoose),
  bindings: createDiscordBindingStorage(mongoose),
  guilds: createDiscordGuildStorage(mongoose),
  security: createDiscordApplicationLookup(mongoose),
  inbox: createDiscordInboxStorage.bind(null, mongoose),
  readSettings: createDiscordManagementSettingsReader({ readAppConfig: getAppConfig }),
  serviceToken: () => process.env.DISCORD_SERVICE_TOKEN,
  slackToken: () => process.env.CHANNEL_SERVICE_TOKEN,
  credentialKey: () => process.env.CREDS_KEY,
});
