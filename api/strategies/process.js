const { FileSources } = require('librechat-data-provider');
const {
  getBalanceConfig,
  importSocialAvatar,
  provisionSocialUser,
  deleteReplacedAvatar,
} = require('@librechat/api');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { resizeAvatar } = require('~/server/services/Files/images/avatar');
const { getAppConfig } = require('~/server/services/Config');
const { updateUser, getUserById, findBalanceByUser, createUserIfAbsent } = require('~/models');

/**
 * Updates the avatar URL and email of an existing user. If the user's avatar URL does not include the query parameter
 * '?manual=true', it updates the user's avatar with the provided URL. For local file storage, it directly updates
 * the avatar URL, while for other storage types, it processes the avatar URL using the specified file strategy.
 * Also updates the email if it has changed (e.g., when a Google Workspace email is updated).
 *
 * @param {IUser} oldUser - The existing user object that needs to be updated.
 * @param {string} avatarUrl - The new avatar URL to be set for the user.
 * @param {AppConfig} appConfig - The application configuration object.
 * @param {string} [email] - Optional. The new email address to update if it has changed.
 *
 * @returns {Promise<void>}
 *          The function updates the user's avatar and/or email and saves the user object. It does not return any value.
 *
 * @throws {Error} Throws an error if there's an issue saving the updated user object.
 */
const handleExistingUser = async (oldUser, avatarUrl, appConfig, email) => {
  const fileStrategy = appConfig?.fileStrategy ?? process.env.CDN_PROVIDER;
  const isLocal = fileStrategy === FileSources.local;
  const updates = {};

  let updatedAvatar = false;
  const hasManualFlag =
    typeof oldUser?.avatar === 'string' && oldUser.avatar.includes('?manual=true');

  if (avatarUrl && isLocal && (!oldUser?.avatar || !hasManualFlag)) {
    updatedAvatar = avatarUrl;
  } else if (avatarUrl && !isLocal && (!oldUser?.avatar || !hasManualFlag)) {
    updatedAvatar = await importSocialAvatar({
      avatarUrl,
      resizeAvatar,
      userId: oldUser._id,
      processAvatar: (params) => getStrategyFunctions(fileStrategy).processAvatar(params),
    });
  }

  if (updatedAvatar) {
    updates.avatar = updatedAvatar;
  }

  /** Update email if it has changed */
  if (email && email.trim() !== oldUser.email) {
    updates.email = email.trim();
  }

  if (Object.keys(updates).length > 0) {
    await updateUser(oldUser._id, updates);
  }

  if (updates.avatar) {
    await deleteReplacedAvatar({
      previous: oldUser.avatar,
      next: updates.avatar,
      user: { id: oldUser._id.toString(), tenantId: oldUser.tenantId },
      config: appConfig,
      strategy: fileStrategy,
      getDeleter: (source) => getStrategyFunctions(source).deleteFile,
    });
  }
};

/**
 * Processes a newly created social user's avatar through the file strategy (a local strategy keeps
 * the provider URL) and returns the stored user.
 *
 * @param {string} newUserId - The new user's id.
 * @param {string} avatarUrl - The provider's avatar URL.
 * @param {AppConfig} appConfig - The application configuration object.
 * @returns {Promise<User>}
 */
const finishNewSocialUser = async (newUserId, avatarUrl, appConfig) => {
  const fileStrategy = appConfig?.fileStrategy ?? process.env.CDN_PROVIDER;
  const isLocal = fileStrategy === FileSources.local;

  if (avatarUrl && !isLocal) {
    await importSocialAvatar({
      avatarUrl,
      resizeAvatar,
      userId: newUserId,
      processAvatar: (params) => getStrategyFunctions(fileStrategy).processAvatar(params),
      save: (avatar) => updateUser(newUserId, { avatar }),
    });
  }

  return await getUserById(newUserId);
};

/**
 * Creates a new user with the provided user details. If the file strategy is not local, the avatar URL is
 * processed using the specified file strategy. The new user is saved to the database with the processed or
 * original avatar URL. The account is admitted under the config of the role it is created with, so an email
 * domain that config excludes fails the login before anything is created. When a concurrent first login
 * created the account first, that account is handled as an existing user instead.
 *
 * @param {Object} params - The parameters object for user creation.
 * @param {string} params.email - The email of the new user.
 * @param {string} params.avatarUrl - The avatar URL of the new user.
 * @param {string} params.provider - The provider of the user's account.
 * @param {string} params.providerKey - The key to identify the provider in the user model.
 * @param {string} params.providerId - The provider-specific ID of the user.
 * @param {string} params.username - The username of the new user.
 * @param {string} params.name - The name of the new user.
 * @param {boolean} [params.emailVerified=false] - Optional. Indicates whether the user's email is verified. Defaults to false.
 * @param {SocialUserLookup} params.lookup - The login's lookup, repeated when the insert loses a concurrent first login.
 *
 * @returns {Promise<User>}
 *          A promise that resolves to the newly created user object.
 *
 * @throws {Error} Throws an error if there's an issue creating or saving the new user object.
 */
const createSocialUser = async ({
  email,
  avatarUrl,
  provider,
  providerKey,
  providerId,
  username,
  name,
  emailVerified,
  lookup,
}) =>
  provisionSocialUser({
    lookup,
    newUser: {
      email,
      avatar: avatarUrl,
      provider,
      [providerKey]: providerId,
      username,
      name,
      emailVerified,
    },
    getBalanceConfig,
    getAppConfig,
    createUserIfAbsent,
    findBalanceByUser,
    finishNewUser: (user, appConfig) => finishNewSocialUser(user._id, avatarUrl, appConfig),
    refreshExistingUser: (user, accountConfig) =>
      handleExistingUser(
        user,
        avatarUrl,
        accountConfig,
        emailVerified === true ? email : undefined,
      ),
  });

module.exports = {
  handleExistingUser,
  createSocialUser,
};
