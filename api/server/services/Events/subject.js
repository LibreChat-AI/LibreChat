const mongoose = require('mongoose');
const {
  createTriggerRuns,
  createEventLogs,
  createConnections,
  createEventStops,
  createWatches,
  createSubscriptions,
  createSubscriptionGrantStorage,
} = require('@librechat/data-schemas');
const {
  createProviders,
  createReplySources,
  awaitsReply,
  createAnswerReader,
  getAgentCheckpointer,
  GenerationJobManager,
  createProxyAwareFetch,
  createSubscriptionHost,
  createManualCapSettlement,
  createRunBalanceCheck,
  createSkillLister,
  createServerToolLister,
  createScheduledPauseCheck,
} = require('@librechat/api');
const { resolveAgentFireAccess } = require('~/server/services/Schedules/access');
const { getModelsConfig } = require('~/server/controllers/ModelController');
const {
  getSkillDbMethods,
  findPluginSkillIds,
  withDeploymentSkillIds,
} = require('~/server/services/Endpoints/agents/skillDeps');
const { findAccessibleResources } = require('~/server/services/PermissionService');
const { getMCPServerTools } = require('~/server/services/Config/mcp');
const { getAppConfig } = require('~/server/services/Config/app');
const { readinessDeps } = require('~/server/services/Schedules/mcp');
const { getMCPServersRegistry } = require('~/config');
const methods = require('~/models');

const subscriptions = createSubscriptions(mongoose);
const connections = createConnections(mongoose);

// Thin wiring over the TypeScript implementation in packages/api: the grant an event
// subscription's owner makes for it, and the check a run it started is put under.
module.exports = createSubscriptionHost({
  storage: createSubscriptionGrantStorage(mongoose),
  getSubscription: subscriptions.get,
  getConnection: connections.get,
  findUser: (id) => methods.findUser({ _id: id }),
  getRoleByName: methods.getRoleByName,
  access: resolveAgentFireAccess,
  projects: {
    getConvo: methods.getConvo,
    getChatProjectGrant: methods.getChatProjectGrant,
    getProjectFiles: methods.getProjectFiles,
  },
  usable: (connection, user) => require('./sharing').usable(connection, user),
  runs: createTriggerRuns(mongoose),
  stops: createEventStops(mongoose),
  watches: createWatches(mongoose),
  generation: {
    getEpoch: (id) => GenerationJobManager.getGenerationEpoch(id),
    getJob: (id) => GenerationJobManager.getJob(id),
    getConvo: methods.getConvo,
  },
  settleManualCap: createManualCapSettlement({
    delivery: methods.settleManualSubscriptionCap,
    log: createEventLogs(mongoose).settle,
  }),
  isOutOfBalance: createRunBalanceCheck(
    {
      getAppConfig,
      getAgent: methods.getAgent,
      findBalance: (userId, options) =>
        methods.findBalanceByUser(userId, { includeReservedCredits: true, ...options }),
    },
    { readOnly: true },
  ),
  usage: subscriptions,
  jobs: GenerationJobManager,
  // What a schedule's run needs to wait for its owner: a subscription's run waits the same way.
  canPauseRuns: createScheduledPauseCheck({
    isSharedStore: () => GenerationJobManager.isRedis,
    getCheckpointer: getAgentCheckpointer,
    getAppConfig,
  }),
  enrollment: {
    getAppConfig,
    resolveGraphAccess: (user) =>
      methods.resolveAgentGraphAccess({
        userId: user.id,
        role: user.role,
        idOnTheSource: user.idOnTheSource,
      }),
    getNodes: methods.getAgentGraphNodes,
    getModelsConfig: (user) => getModelsConfig({ user }),
    ensureConfigServers: (config) => getMCPServersRegistry().ensureConfigServers(config),
    getServers: (user, config) =>
      getMCPServersRegistry().getAllServerConfigs(user.id, config, user.role),
  },
  readiness: readinessDeps,
  // The tools of a whole server and the skills an agent uses, each to be allowed by itself.
  groups: {
    listTools: createServerToolLister({ ...readinessDeps, getCachedTools: getMCPServerTools }),
    knownTools: getMCPServerTools,
    listSkills: createSkillLister({
      findAccessibleResources,
      findPluginSkillIds,
      withDeploymentSkillIds,
      getRoleByName: methods.getRoleByName,
      listSkillsByAccess: getSkillDbMethods().listSkillsByAccess,
    }),
  },
  // Posting a run's answer back where its event came from, in the install's name.
  reply: {
    answer: createAnswerReader(methods.getRunAnswer),
    awaits: awaitsReply,
    source: createReplySources({
      getAppConfig,
      env: process.env,
      providers: createProviders({ fetch: createProxyAwareFetch(), credentials: connections }),
    }),
  },
});
