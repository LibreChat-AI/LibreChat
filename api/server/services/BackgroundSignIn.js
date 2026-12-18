const client = require('openid-client');
const {
  buildOpenIDRefreshParams,
  createBackgroundSignInHost,
  createOpenIDBackgroundProvider,
} = require('@librechat/api');
const flights = require('~/server/services/OpenIDRefreshFlight');
const methods = require('~/models');

const redirectUri = `${process.env.DOMAIN_SERVER || 'http://localhost:3080'}${
  process.env.OPENID_CALLBACK_URL || '/oauth/openid/callback'
}`;

module.exports = createBackgroundSignInHost({
  methods,
  flights,
  flowSecret: process.env.CREDS_KEY,
  // All loaded on first use: these modules load services that load this one.
  getAppConfig: (options) => require('~/server/services/Config').getAppConfig(options),
  readChannelRun: (...scope) => require('./ChannelAuthority').storage.read(...scope),
  readSlackProfile: (...actor) => require('./ChannelAuthority').readSlackProfile(...actor),
  redirectUri,
  clientUrl: process.env.DOMAIN_CLIENT || 'http://localhost:3080',
  provider: createOpenIDBackgroundProvider({
    client,
    redirectUri,
    scope: process.env.OPENID_SCOPE,
    audience: process.env.OPENID_AUDIENCE,
    getRefreshParams: () => buildOpenIDRefreshParams(),
    getConfig: () => require('~/strategies/openidStrategy').getOpenIdConfig(),
  }),
});
