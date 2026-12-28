const client = require('openid-client');
const {
  readOpenIDLogin,
  buildOpenIDRefreshParams,
  createBackgroundSignInHost,
  createOpenIDBackgroundProvider,
} = require('@librechat/api');
const { createChannelRunStorage } = require('@librechat/data-schemas');
const mongoose = require('mongoose');
const flights = require('~/server/services/OpenIDRefreshFlight');
const readSlackProfile = require('./SlackProfile');
const { runSignIn } = require('./Agents/host');
const methods = require('~/models');

const getLogin = () => readOpenIDLogin(process.env);

module.exports = createBackgroundSignInHost({
  methods,
  flights,
  flowSecret: process.env.CREDS_KEY,
  // Loaded on first use, like the strategy below: these modules load services that load this one.
  getAppConfig: (options) => require('~/server/services/Config').getAppConfig(options),
  readChannelRun: createChannelRunStorage(mongoose).read,
  readSlackProfile,
  getLogin,
  remote: runSignIn.client,
  clientUrl: process.env.DOMAIN_CLIENT || 'http://localhost:3080',
  provider: createOpenIDBackgroundProvider({
    client,
    getLogin,
    getRefreshParams: () => buildOpenIDRefreshParams(),
    getConfig: () => require('~/strategies/openidStrategy').getOpenIdConfig(),
  }),
});
