const mongoose = require('mongoose');
const { CacheKeys } = require('librechat-data-provider');
const {
  createDiscordDeploymentKeys,
  createDiscordIngressRuntime,
  createDiscordCommandExecutor,
  createDiscordQueue,
  createDiscordRateStore,
  ioredisClient,
  createDiscordLinkRuntime,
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
  configureDiscordClock,
  createDiscordApplicationLookup,
  createDiscordPublicKeys,
  createDiscordApplicationStorage,
  createDiscordGuildStorage,
  createDiscordAdmissionLookup,
  createDiscordAckMarker,
  createDiscordBindingStorage,
  createDiscordConsentStorage,
  createDiscordProofStorage,
  createDiscordBrowserSessionStorage,
  createDiscordEffectStorage,
  createDiscordWebhookPause,
  logger,
  createDiscordInboxStorage,
} = require('@librechat/data-schemas');
const { getAppConfig } = require('~/server/services/Config');

const db = require('~/models');
const { dispatchAgentTrigger } = require('./Agents/triggers');
const readSettings = createDiscordManagementSettingsReader({ readAppConfig: getAppConfig });
configureDiscordClock(mongoose, readSettings);
const common = {
  admission: createDiscordAdmissionLookup(mongoose),
  security: createDiscordApplicationLookup(mongoose),
  serviceToken: () => process.env.DISCORD_SERVICE_TOKEN,
  slackToken: () => process.env.CHANNEL_SERVICE_TOKEN,
  credentialKey: () => process.env.CREDS_KEY,
  previousCredentialKey: () => process.env.CREDS_KEY_PREVIOUS,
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
const work = createDiscordExecutionRuntime({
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
});
const queue = createDiscordQueue({
  redis: ioredisClient,
  policy: readSettings,
  warn: logger.warn.bind(logger),
});
module.exports = {
  descriptor,
  personal,
  link: createDiscordLinkRuntime({
    ...common,
    readAppConfig: getAppConfig,
    consent,
    bindings,
    guilds: createDiscordGuildStorage(mongoose),
    applications: createDiscordApplicationStorage(mongoose),
    proofs: createDiscordProofStorage(mongoose),
    browserSessions: createDiscordBrowserSessionStorage(mongoose),
    canUse: access,
    provider: createDiscordProviderFactory({
      publicBaseUrl: process.env.DOMAIN_SERVER,
      fetch: createProxyAwareFetch(),
    }),
    sessionSecret: process.env.JWT_SECRET,
    publicBaseUrl: process.env.DOMAIN_SERVER,
    clientBaseUrl: process.env.DOMAIN_CLIENT,
    logger,
  }),
  ...createDiscordIngressRuntime({
    ...common,
    channels: descriptor.channels,
    fast: createDiscordCommandExecutor({
      ...common,
      consent,
      bindings,
      access: db,
      findUser: db.findUser,
      readAppConfig: getAppConfig,
      webBase: process.env.DOMAIN_CLIENT || process.env.DOMAIN_SERVER,
    }),
    publicKeys: createDiscordPublicKeys(mongoose),
    signingKey: () => process.env.DISCORD_EDGE_SIGNING_KEY,
    queue,
    sender: createDiscordAskSender({ ...common, bindings, consent, canUse: access }),
    readSettings,
    markFlushed: createDiscordAckMarker(mongoose),
    inbox: createDiscordInboxStorage.bind(null, mongoose),
    rateStore: createDiscordRateStore(ioredisClient),
    logger,
    metrics: discordMetricsSink,
  }),
  work,
  startWorker: () => queue.start(work.run, process.env.DISCORD_WORKER_ROLE === 'worker'),
  stopWorker: queue.stop,
};
