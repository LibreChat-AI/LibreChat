const {
  createChannelApplicationAuthority,
  createChannelApplicationPolicy,
  encryptCredential,
  decryptCredential,
} = require('@librechat/api');
const {
  createChannelIdentityStorage,
  createChannelRunStorage,
  createResponseStorage,
  createSlackHomeStorage,
  logger,
} = require('@librechat/data-schemas');
const mongoose = require('mongoose');
const readSlackProfile = require('./SlackProfile');
const { getAppConfig } = require('./Config');
const { getEffectivePermissions } = require('./PermissionService');
const db = require('~/models');

module.exports = createChannelApplicationAuthority({
  storage: createChannelRunStorage(mongoose),
  policy: createChannelApplicationPolicy({
    readAppConfig: getAppConfig,
    findUser: db.findUser,
    isPrincipalActive: db.isAgentTriggerPrincipalActive,
  }),
  textKeys: { store: db, getKey: () => process.env.CREDS_KEY ?? '' },
  channels: db,
  identityStorage: createChannelIdentityStorage(mongoose),
  homeStorage: createSlackHomeStorage(mongoose),
  // Loaded on first use, so that loading this module does not load the OpenID client.
  requireSignIn: (...run) => require('./BackgroundSignIn').requireInChannel(...run),
  onLinkReplyError: () => logger.warn('[Channels] Slack account-link message update failed'),
  readSlackProfile,
  findUser: (id) => db.findUser({ _id: id }),
  getRole: db.getRoleByName,
  isPrincipalActive: db.isAgentTriggerPrincipalActive,
  publicBaseUrl: process.env.DOMAIN_CLIENT || 'http://localhost:3080',
  access: { getAgent: db.getAgent, getEffectivePermissions },
  credentials: {
    encrypt: encryptCredential,
    decrypt: decryptCredential,
    responses: createResponseStorage(mongoose, {
      ...db.fixedScheduleWrites,
      getMCPAppMessageBudget: db.getMCPAppMessageBudget,
    }),
    createKey: db.createAgentApiKey,
    getKey: db.getAgentApiKeyById,
    deleteKey: db.deleteAgentApiKey,
  },
});
