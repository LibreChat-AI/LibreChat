const cookie = require('cookie');
const {
  createImageAuthorizationMiddleware,
  getAppConfigOptionsFromUser,
  getAzureContainerClient,
  createAzureImageURL,
  getBasePath,
  isEnabled,
} = require('@librechat/api');
const {
  isTrashedImagePath,
  findSession,
  getAgent,
  getUserById,
  getUserPrincipals,
  hasCapabilityForPrincipals,
  hasPermission,
} = require('~/models');
const { getAppConfig } = require('~/server/services/Config');

/**
 * Thin Express adapter for the typed image-authorization service in `@librechat/api`.
 * @param {{secureImageLinks?: boolean}} [config]
 */
function createValidateImageRequest(config = {}) {
  const options = {
    secureImageLinks: config.secureImageLinks,
  };

  const deps = {
    parseCookies: cookie.parse,
    isTrashedImagePath,
    getStoredImageURL: createAzureImageURL({
      env: process.env,
      getContainer: getAzureContainerClient,
    }),
    isOpenIdReuseEnabled: () => isEnabled(process.env.OPENID_REUSE_TOKENS),
    getBasePath,
    findSession,
    getAgent,
    getUserById,
    getUserPrincipals,
    hasCapabilityForPrincipals,
    hasPermission,
    getImageConfig: async ({ userId, user }) => {
      const appConfig = await getAppConfig(
        getAppConfigOptionsFromUser({ ...user, id: userId }, user.tenantId),
      );
      return {
        secureImageLinks: appConfig.secureImageLinks,
      };
    },
  };

  return createImageAuthorizationMiddleware(options, deps);
}

module.exports = createValidateImageRequest;
