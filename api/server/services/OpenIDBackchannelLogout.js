const { logger, runAsSystem, DEFAULT_REFRESH_TOKEN_EXPIRY } = require('@librechat/data-schemas');
const { createBackchannelLogoutHandlers, math, getHttpsProxyAgent } = require('@librechat/api');
const { getOpenIdConfig } = require('~/strategies/openidStrategy');
const openIdDiscovery = require('~/server/services/OpenIDDiscovery');
const {
  getBackchannelLogoutConfig,
  getProviderSessionClient,
  isOpenIdConfigured,
  revokeProviderSession,
} = require('~/server/services/ProviderSession');

const { requireBackchannelLogoutEnabled, parseBackchannelLogoutBody, handleBackchannelLogout } =
  createBackchannelLogoutHandlers({
    getConfig: getBackchannelLogoutConfig,
    getClient: getProviderSessionClient,
    isOpenIdConfigured,
    retryDiscovery: openIdDiscovery.retry,
    getJwksUri: () => getOpenIdConfig().serverMetadata().jwks_uri,
    getCacheMaxAgeMs: () => math(process.env.OPENID_JWKS_URL_CACHE_TIME, 60000),
    getRequestAgent: getHttpsProxyAgent,
    revokeProviderSession: (data) => runAsSystem(() => revokeProviderSession(data)),
    getRefreshTokenExpiryMs: () =>
      math(process.env.REFRESH_TOKEN_EXPIRY, DEFAULT_REFRESH_TOKEN_EXPIRY),
    logger,
  });

module.exports = {
  requireBackchannelLogoutEnabled,
  parseBackchannelLogoutBody,
  handleBackchannelLogout,
};
