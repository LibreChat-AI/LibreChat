const {
  createRunIngress,
  setSubmissionHost,
  listMessageReaders,
  createSubmissionAsker,
  buildRunHostStorage,
  readRunHostSettings,
  GenerationJobManager,
  createRunSignInSwitch,
  createTurnSignInReader,
  createRunGrantReader,
  createEventRowReader,
  createQueuedSessionReader,
} = require('@librechat/api');
const { getAppConfig } = require('~/server/services/Config');
const db = require('~/models');

const signingSecret = () => process.env.JWT_SECRET;

/** What a run is given to work with, for its user. */
const readGrant = createRunGrantReader({
  findUser: db.findUser,
  getRoleByName: db.getRoleByName,
  getAppConfig,
  getKey: () => process.env.CREDS_KEY,
});

/** Where a run leaves its request: into this process or, once configured, another. */
const ingress = createRunIngress({
  signingSecret,
  readGrant,
  readEventRow: createEventRowReader(GenerationJobManager),
  readFixed: (req) => require('../Schedules/approval')(req),
  listReaders: listMessageReaders,
  jobs: GenerationJobManager,
  readTurnSignIn: createTurnSignInReader({
    readQueuedSession: createQueuedSessionReader({
      getQueuedOpenIDSession: db.getQueuedOpenIDSession,
      getKey: () => process.env.CREDS_KEY,
    }),
  }),
});

/** Which process answers for the tokens of signed-in people. */
const runSignIn = createRunSignInSwitch();

/** Reads `endpoints.agents.host`. The generation streams must be configured before. */
const readHostSettings = (appConfig) =>
  readRunHostSettings(appConfig?.endpoints?.agents, GenerationJobManager.isRedis, process.env);

/** Hands runs to the configured process from now on. */
const configureRunHost = (appConfig) => {
  const settings = readHostSettings(appConfig);
  ingress.configure(settings?.host);
  setSubmissionHost(settings && createSubmissionAsker(settings));
  void buildRunHostStorage(db, appConfig);
};

module.exports = {
  ...ingress,
  runSignIn,
  readGrant,
  signingSecret,
  configureRunHost,
  readHostSettings,
};
