const client = require('openid-client');
const { CacheKeys } = require('librechat-data-provider');
const { limitExchanges, buildOboCacheKey, createTokenExchange } = require('@librechat/api');
const { getOpenIdConfig } = require('~/strategies/openidStrategy');
const { runSignIn } = require('~/server/services/Agents/host');
const getLogStores = require('~/cache/getLogStores');

const exchangeOboToken = createTokenExchange({
  getConfig: () => getOpenIdConfig(),
  request: (...args) => client.genericGrantRequest(...args),
  getCache: () => getLogStores(CacheKeys.OPENID_EXCHANGED_TOKENS),
});

module.exports = {
  /** A process that only executes runs has no login client and asks the web process. */
  exchangeOboToken: runSignIn.exchangeVia(exchangeOboToken),
  exchangeForPages: runSignIn.limitedVia(limitExchanges(exchangeOboToken)),
  __internals: {
    buildOboCacheKey,
  },
};
