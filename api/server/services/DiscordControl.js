const mongoose = require('mongoose');
const { CacheKeys } = require('librechat-data-provider');
const {
  createDiscordDeploymentKeys,
  createDiscordIngressRuntime,
  createDiscordBrowserConsent,
  createDiscordPersonalLinks,
  createDiscordProviderFactory,
  createDiscordAgentAccess,
  createDiscordAskSender,
  normalizeDiscordInteraction,
  createDiscordRegistration,
  createDiscordExecutionRuntime,
  GenerationJobManager,
  createProxyAwareFetch,
  createDiscordManagementSettingsReader,
  discordMetricsSink,
  standardCache,
} = require('@librechat/api');
const {
  createDiscordApplicationLookup,
  createDiscordApplicationStorage,
  createDiscordGuildStorage,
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
const { dispatchAgentTrigger } = require('./Agents/triggers');
const readSettings = createDiscordManagementSettingsReader({ readAppConfig: getAppConfig });
const common = {
  admission: createDiscordAdmissionLookup(mongoose),
  security: createDiscordApplicationLookup(mongoose),
  serviceToken: () => process.env.DISCORD_SERVICE_TOKEN,
  slackToken: () => process.env.CHANNEL_SERVICE_TOKEN,
  credentialKey: () => process.env.CREDS_KEY,
  keys: createDiscordDeploymentKeys(process.env),
};
const access = createDiscordAgentAccess({ access: db, findUser: db.findUser });
const bindings = createDiscordBindingStorage(mongoose);
const consent = createDiscordConsentStorage(mongoose);
const personal = createDiscordPersonalLinks({
  applications: createDiscordApplicationStorage(mongoose),
  guilds: createDiscordGuildStorage(mongoose),
  bindings,
  consent,
  readSettings,
  canUse: access,
  keys: common.keys,
  provider: createDiscordProviderFactory({
    publicBaseUrl: process.env.DOMAIN_SERVER,
    fetch: createProxyAwareFetch(),
    cache: standardCache(CacheKeys.DISCORD_METADATA),
  }),
});
/** The API's Discord Channels registration on the shared provider descriptor. */
const descriptor = createDiscordRegistration({
  normalize: normalizeDiscordInteraction,
  links: personal.links,
});
module.exports = {
  descriptor,
  personal,
  browser: createDiscordBrowserConsent({
    ...common,
    readSettings,
    consent,
    bindings,
    canUse: access,
  }),
  ...createDiscordIngressRuntime({
    ...common,
    channels: descriptor.channels,
    sender: createDiscordAskSender({ ...common, bindings, consent, canUse: access }),
    readSettings,
    markFlushed: createDiscordAckMarker(mongoose),
    inbox: createDiscordInboxStorage.bind(null, mongoose),
    logger,
    metrics: discordMetricsSink,
  }),
  work: createDiscordExecutionRuntime({
    ...common,
    readAppConfig: getAppConfig,
    effects: createDiscordEffectStorage.bind(null, mongoose),
    generation: {
      dispatch: dispatchAgentTrigger,
      resume: GenerationJobManager.getResumeState.bind(GenerationJobManager),
      job: GenerationJobManager.getJob.bind(GenerationJobManager),
      stop: GenerationJobManager.abortJob.bind(GenerationJobManager),
      message: db.getMessage,
    },
    consent,
    bindings,
    pause: createDiscordWebhookPause(mongoose),
    access: db,
    findUser: db.findUser,
    fetch: createProxyAwareFetch(),
    webBase: process.env.DOMAIN_CLIENT || process.env.DOMAIN_SERVER,
    logger,
    metrics: discordMetricsSink,
  }),
};
