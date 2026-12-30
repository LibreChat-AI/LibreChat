/** What the web process looks up when a run that executes elsewhere needs a token of its user. */
const mongoose = require('mongoose');
const { CacheKeys } = require('librechat-data-provider');
const { createPersonTokens, GenerationJobManager } = require('@librechat/api');
const { createResponseStorage } = require('@librechat/data-schemas');
const { createOpenIDSessionTokenProvider } = require('~/server/services/OpenIDSessionRefresh');
const { createOboTrustChecker } = require('~/server/services/OboPolicyService');
const { exchangeForPages, exchangeOboToken } = require('~/server/services/OboTokenService');
const { resolveAllMcpConfigs } = require('~/server/services/MCP');
const backgroundSignIn = require('~/server/services/BackgroundSignIn');
const { getAppConfig } = require('~/server/services/Config');
const getLogStores = require('~/cache/getLogStores');
const db = require('~/models');

module.exports = {
  isBanned: require('~/cache/accountBan'),
  issue: backgroundSignIn.issue,
  readPerson: createPersonTokens({
    createOpenIDSessionTokenProvider,
    getSessions: () => getLogStores(CacheKeys.OPENID_SESSION),
  }),
  exchange: exchangeOboToken,
  limited: exchangeForPages,
  isTrusted: createOboTrustChecker(),
  db,
  responses: createResponseStorage(mongoose),
  jobs: GenerationJobManager,
  resolveServers: resolveAllMcpConfigs,
  getConfig: ({ id, role, tenantId, idOnTheSource }) =>
    getAppConfig({ role, userId: id, tenantId, idOnTheSource }),
  env: process.env,
};
