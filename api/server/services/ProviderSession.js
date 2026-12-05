const { logger } = require('@librechat/data-schemas');
const { createProviderSessionService, getOpenIdSessionExpiry } = require('@librechat/api');
const { getOpenIdConfig } = require('~/strategies/openidStrategy');
const { getAppConfig } = require('~/server/services/Config');
const {
  establishProviderSession,
  authorizeProviderSession,
  revokeProviderSession,
} = require('~/models');

const {
  getProviderSessionAuthorizer,
  getBackchannelLogoutConfig,
  initializeBackchannelLogoutConfig,
  getProviderSessionClient,
  isOpenIdConfigured,
  revokeProviderSession: revokeProviderSessionService,
  providerSessionAuthorizer,
} = createProviderSessionService({
  methods: {
    establish: establishProviderSession,
    authorize: authorizeProviderSession,
    revoke: revokeProviderSession,
  },
  getAppConfig,
  getOpenIdClient: getOpenIdConfig,
  getClientId: () => process.env.OPENID_CLIENT_ID,
  getLoginSessionMaxAgeMs: () => getOpenIdSessionExpiry(),
  logger,
});

module.exports = {
  getProviderSessionAuthorizer,
  getBackchannelLogoutConfig,
  initializeBackchannelLogoutConfig,
  getProviderSessionClient,
  isOpenIdConfigured,
  revokeProviderSession: revokeProviderSessionService,
  providerSessionAuthorizer,
};
