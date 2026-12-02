const mongoose = require('mongoose');
const {
  createDiscordIngressRuntime,
  createDiscordBrowserConsent,
  createDiscordAgentAccess,
  createDiscordExecutionRuntime,
  createProxyAwareFetch,
  createDiscordManagementSettingsReader,
} = require('@librechat/api');
const {
  createDiscordApplicationLookup,
  createDiscordAdmissionLookup,
  createDiscordAckMarker,
  createDiscordBindingStorage,
  createDiscordConsentStorage,
  createDiscordEffectStorage,
  createDiscordWebhookPause,
  logger,
  createDiscordInboxStorage,
} = require('@librechat/data-schemas');
const { getAppConfig } = require('~/server/services/Config');

const db = require('~/models');
const readSettings = createDiscordManagementSettingsReader({ readAppConfig: getAppConfig });
const common = {
  admission: createDiscordAdmissionLookup(mongoose),
  security: createDiscordApplicationLookup(mongoose),
  serviceToken: () => process.env.DISCORD_SERVICE_TOKEN,
  slackToken: () => process.env.CHANNEL_SERVICE_TOKEN,
  credentialKey: () => process.env.CREDS_KEY,
};
module.exports = {
  browser: createDiscordBrowserConsent({
    ...common,
    readSettings,
    consent: createDiscordConsentStorage(mongoose),
    bindings: createDiscordBindingStorage(mongoose),
    canUse: createDiscordAgentAccess({ access: db, findUser: db.findUser }),
  }),
  ...createDiscordIngressRuntime({
    ...common,
    readSettings,
    markFlushed: createDiscordAckMarker(mongoose),
    inbox: createDiscordInboxStorage.bind(null, mongoose),
  }),
  work: createDiscordExecutionRuntime({
    ...common,
    readAppConfig: getAppConfig,
    effects: createDiscordEffectStorage.bind(null, mongoose),
    consent: createDiscordConsentStorage(mongoose),
    bindings: createDiscordBindingStorage(mongoose),
    pause: createDiscordWebhookPause(mongoose),
    access: db,
    findUser: db.findUser,
    fetch: createProxyAwareFetch(),
    webBase: process.env.DOMAIN_CLIENT || process.env.DOMAIN_SERVER,
    logger,
  }),
};
