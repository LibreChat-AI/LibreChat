const { createRunIngress, readRunHostSettings, GenerationJobManager } = require('@librechat/api');

const signingSecret = () => process.env.JWT_SECRET;

/** Where a run leaves its request: into this process or, once configured, another. */
const ingress = createRunIngress({ signingSecret });

/** Reads `endpoints.agents.host`. The generation streams must be configured before. */
const readHostSettings = (appConfig) =>
  readRunHostSettings(appConfig?.endpoints?.agents, GenerationJobManager.isRedis);

/** Hands runs to the configured process from now on. */
const configureRunHost = (appConfig) => ingress.configure(readHostSettings(appConfig)?.host);

module.exports = { ...ingress, signingSecret, configureRunHost, readHostSettings };
