const client = require('openid-client');
const { createBackgroundSignInHost, createOpenIDBackgroundProvider } = require('@librechat/api');
const methods = require('~/models');

const serverUrl = process.env.DOMAIN_SERVER || 'http://localhost:3080';
const redirectUri = new URL(
  `${serverUrl}${process.env.OPENID_CALLBACK_URL || '/oauth/openid/callback'}`,
).href;

module.exports = createBackgroundSignInHost({
  methods,
  // Both loaded on first use: these modules load services that load this one.
  getAppConfig: (options) => require('~/server/services/Config').getAppConfig(options),
  serverUrl,
  redirectUri,
  clientUrl: process.env.DOMAIN_CLIENT || 'http://localhost:3080',
  provider: createOpenIDBackgroundProvider({
    client,
    redirectUri,
    getConfig: () => require('~/strategies/openidStrategy').getOpenIdConfig(),
  }),
});
