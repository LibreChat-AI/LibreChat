const client = require('openid-client');
const mongoose = require('mongoose');
const {
  createScheduledOboService,
  OboTokenResolutionError,
  getSafeErrorMetadata,
} = require('@librechat/api');
const { CacheKeys } = require('librechat-data-provider');
const { logger } = require('@librechat/data-schemas');
const { getMCPServersRegistry, getFlowStateManager } = require('~/config');
const { getAppConfig } = require('~/server/services/Config/app');
const { getModelsConfig } = require('~/server/controllers/ModelController');
const { getOpenIdConfig } = require('~/strategies/openidStrategy');
const { resolveAgentFireAccess } = require('./access');
const { createOboTrustChecker } = require('~/server/services/OboPolicyService');
const { getLogStores } = require('~/cache');
const methods = require('~/models');

let service;

function getService() {
  if (service) return service;
  service = createScheduledOboService({
    previewKey: process.env.CREDS_KEY,
    tokens: {
      findToken: methods.findToken,
      listTokens: (query) => mongoose.models.Token.find(query).lean(),
      createToken: methods.createToken,
      updateToken: methods.updateToken,
      deleteTokens: methods.deleteTokens,
    },
    flowManager: getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
    getUser: (id) => methods.findUser({ _id: id }),
    getSchedule: (id, userId) => methods.getScheduleById(id, userId),
    isOwnerActive: (id) => methods.isAgentTriggerPrincipalActive(id),
    getAppConfig,
    ensureConfigServers: (config) => getMCPServersRegistry().ensureConfigServers(config),
    getServerConfigs: (userId, config, role) =>
      getMCPServersRegistry().getAllServerConfigs(userId, config, role),
    findPluginAuthsByKeys: methods.findPluginAuthsByKeys,
    getRoleByName: methods.getRoleByName,
    agentAccess: resolveAgentFireAccess,
    getOpenIdConfig,
    requestGrant: (config, grantType, parameters) =>
      client.genericGrantRequest(config, grantType, parameters),
    isOboConfigTrusted: (config) => createOboTrustChecker()(config),
    getAgentGraphNodes: methods.getAgentGraphNodes,
    resolveAgentGraphAccess: (user) =>
      methods.resolveAgentGraphAccess({
        userId: user.id,
        role: user.role,
        idOnTheSource: user.idOnTheSource,
      }),
    getModelsConfig: (user) => getModelsConfig({ user }),
  });
  return service;
}

/** Resolver wired into scheduled MCP preflight and the agents initializer. */
const resolve = (...args) => getService().resolve(...args);

function sendFailure(res, error, fallback) {
  if (error instanceof OboTokenResolutionError && !error.retryable) {
    res.status(400).json({ error: fallback });
    return;
  }
  res.status(503).json({ error: 'Scheduled OBO authorization unavailable. Try again later.' });
}

async function describeFromRequest(req, res) {
  const userId = req.user?.id;
  const { id: scheduleId } = req.params;
  if (!userId) {
    res.status(401).end();
    return;
  }
  try {
    const targets = await getService().describeSchedule(userId, scheduleId);
    res.json({ targets });
  } catch (error) {
    sendFailure(res, error, 'This schedule has no authorizable OBO server');
  }
}

async function enrollFromRequest(req, res) {
  const userId = req.user?.id;
  const { id: scheduleId, server: serverName } = req.params;
  const session = req.session?.openidTokens;
  const openIdSessionRefresh = require('~/server/services/OpenIDSessionRefresh');
  let user = null;
  try {
    user = userId ? await methods.findUser({ _id: userId }) : null;
  } catch {
    res.status(503).json({ error: 'Scheduled OBO authorization unavailable. Try again later.' });
    return;
  }
  if (
    !user ||
    !user.openidId ||
    !user.openidIssuer ||
    !session ||
    session.appUserId !== userId ||
    session.openidSubject !== user.openidId ||
    session.openidIssuer !== user.openidIssuer ||
    (session.tenantId ?? null) !== (user.tenantId ?? null) ||
    !session.accessToken ||
    !openIdSessionRefresh.isLiveAccessTokenValid(session)
  ) {
    res
      .status(401)
      .json({ error: 'Sign in with a live OpenID session to authorize scheduled OBO' });
    return;
  }
  const { expectedScopes, expectedBinding } = req.body ?? {};
  if (
    typeof expectedScopes !== 'string' ||
    !expectedScopes ||
    expectedScopes.length > 2048 ||
    typeof expectedBinding !== 'string' ||
    !/^[a-f0-9]{64}$/.test(expectedBinding)
  ) {
    res
      .status(400)
      .json({ error: 'Confirm the current OBO endpoint and scopes before authorizing' });
    return;
  }
  try {
    await getService().enroll(
      userId,
      scheduleId,
      serverName,
      session.accessToken,
      expectedScopes,
      expectedBinding,
    );
    res.status(204).end();
  } catch (error) {
    sendFailure(res, error, 'This schedule or OBO server cannot be authorized offline');
  }
}

async function revokeFromRequest(req, res) {
  const userId = req.user?.id;
  const { id: scheduleId, server: serverName } = req.params;
  if (!userId) {
    res.status(401).end();
    return;
  }
  try {
    await getService().revoke(userId, scheduleId, serverName);
    res.status(204).end();
  } catch (error) {
    sendFailure(res, error, 'This schedule or OBO server has no offline authorization');
  }
}

/** Best-effort cleanup after a schedule is deleted; residual grants still expire with their TTL. */
async function purgeSchedule(userId, scheduleId) {
  try {
    await getService().purgeSchedule(userId, scheduleId);
  } catch (error) {
    logger.warn(
      `[schedules] scheduled OBO grant cleanup failed for ${scheduleId}`,
      getSafeErrorMetadata(error),
    );
  }
}

module.exports = {
  resolve,
  describeFromRequest,
  enrollFromRequest,
  revokeFromRequest,
  purgeSchedule,
};
