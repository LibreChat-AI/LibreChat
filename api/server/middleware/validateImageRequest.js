const cookie = require('cookie');
const {
  createImageAuthorizationMiddleware,
  getAppConfigOptionsFromUser,
  getAzureContainerClient,
  createAzureImageResolver,
  createS3ImageResolver,
  getBasePath,
  canReadFile,
  isEnabled,
} = require('@librechat/api');
const {
  isTrashedImagePath,
  findSession,
  getAzureFiles,
  getS3Files,
  getAgent,
  getAgents,
  getUserById,
  getUserPrincipals,
  hasCapabilityForPrincipals,
  hasPermission,
} = require('~/models');
const { getResourcePermissionsMap } = require('~/server/services/PermissionService');
const { getAppConfig } = require('~/server/services/Config');
const isBanned = require('~/cache/accountBan');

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
    isBanned,
    isTrashedImagePath,
    getAzureImages: createAzureImageResolver({
      env: process.env,
      getContainer: getAzureContainerClient,
    }),
    getS3Images: createS3ImageResolver({
      env: process.env,
    }),
    canReadFile: (viewer, file) =>
      canReadFile(viewer, file, { getAgents, getResourcePermissionsMap }),
    getAzureFiles,
    getS3Files,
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
