const { logger } = require('@librechat/data-schemas');
const { isEnabled, authenticateSocialUser } = require('@librechat/api');
const { createSocialUser, handleExistingUser } = require('./process');
const { getAppConfig } = require('~/server/services/Config');
const { findUser, updateUser } = require('~/models');

const socialLogin =
  (provider, getProfileDetails, options = {}) =>
  async (accessToken, refreshToken, idToken, profile, cb) => {
    try {
      const user = await authenticateSocialUser(
        { findUser, updateUser, getAppConfig, createSocialUser, handleExistingUser },
        provider,
        getProfileDetails({ idToken, profile }),
        {
          existingUsersOnly: options.existingUsersOnly,
          allowRegistration: isEnabled(process.env.ALLOW_SOCIAL_REGISTRATION),
        },
      );
      if (!user) {
        return cb(null, false, { message: 'User does not exist' });
      }
      return refreshToken && provider === 'google'
        ? cb(null, user, { refreshToken })
        : cb(null, user);
    } catch (err) {
      logger.error(`[${provider}Login]`, err);
      return cb(err);
    }
  };

module.exports = socialLogin;
