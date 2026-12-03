const { logger } = require('@librechat/data-schemas');
const { ErrorTypes } = require('librechat-data-provider');
const {
  isEnabled,
  bindSocialSubject,
  getSocialLoginEmail,
  resolveSocialUser,
  isEmailDomainAllowed,
  isSocialRegistrationEmailAllowed,
  resolvePreAuthAppConfig,
  resolveAppConfigForUser,
} = require('@librechat/api');
const { createSocialUser, handleExistingUser } = require('./process');
const { getAppConfig } = require('~/server/services/Config');
const { findUser, updateUser } = require('~/models');

const socialLogin =
  (provider, getProfileDetails, options = {}) =>
  async (accessToken, refreshToken, idToken, profile, cb) => {
    try {
      const { email, id, avatarUrl, username, name, emailVerified } = getProfileDetails({
        idToken,
        profile,
      });

      const baseConfig = await resolvePreAuthAppConfig(getAppConfig);
      if (
        emailVerified === true &&
        !isEmailDomainAllowed(email, baseConfig?.registration?.allowedDomains)
      ) {
        logger.error(
          `[${provider}Login] Authentication blocked - email domain not allowed [Email: ${email}]`,
        );
        const error = new Error(ErrorTypes.AUTH_FAILED);
        error.code = ErrorTypes.AUTH_FAILED;
        error.message = 'Email domain not allowed';
        return cb(error);
      }

      const lookup = { findUser, provider, providerId: id, email, emailVerified };
      const result = await resolveSocialUser(lookup, true);
      if (result.error) {
        const error = new Error(result.error);
        error.code = result.error;
        if (result.conflictingProvider) {
          error.provider = result.conflictingProvider;
        }
        return cb(error);
      }
      const existingUser = result.user;

      const appConfig = existingUser
        ? await resolveAppConfigForUser(getAppConfig, existingUser)
        : baseConfig;

      const admittedEmail = getSocialLoginEmail(lookup, existingUser);
      if (
        (emailVerified !== true &&
          !isEmailDomainAllowed(admittedEmail, baseConfig?.registration?.allowedDomains)) ||
        !isEmailDomainAllowed(admittedEmail, appConfig?.registration?.allowedDomains)
      ) {
        logger.error(
          `[${provider}Login] Authentication blocked - email domain not allowed [Email: ${email}]`,
        );
        const error = new Error(ErrorTypes.AUTH_FAILED);
        error.code = ErrorTypes.AUTH_FAILED;
        error.message = 'Email domain not allowed';
        return cb(error);
      }

      const passResult = (user) =>
        refreshToken && provider === 'google' ? cb(null, user, { refreshToken }) : cb(null, user);

      if (existingUser) {
        const user = await bindSocialSubject(existingUser, lookup, updateUser);
        if (!user) {
          const error = new Error(ErrorTypes.AUTH_FAILED);
          error.code = ErrorTypes.AUTH_FAILED;
          return cb(error);
        }
        await handleExistingUser(
          user,
          avatarUrl,
          appConfig,
          emailVerified === true ? email : undefined,
        );
        return passResult(user);
      }

      if (options.existingUsersOnly) {
        logger.error(
          `[${provider}Login] Admin auth blocked - user does not exist [Email: ${email}]`,
        );
        return cb(null, false, { message: 'User does not exist' });
      }

      const ALLOW_SOCIAL_REGISTRATION = isEnabled(process.env.ALLOW_SOCIAL_REGISTRATION);
      if (!ALLOW_SOCIAL_REGISTRATION) {
        logger.error(
          `[${provider}Login] Registration blocked - social registration is disabled [Email: ${email}]`,
        );
        const error = new Error(ErrorTypes.AUTH_FAILED);
        error.code = ErrorTypes.AUTH_FAILED;
        error.message = 'Social registration is disabled';
        return cb(error);
      }

      if (!isSocialRegistrationEmailAllowed(lookup)) {
        const error = new Error(ErrorTypes.AUTH_FAILED);
        error.code = ErrorTypes.AUTH_FAILED;
        return cb(error);
      }

      const newUser = await createSocialUser({
        email,
        avatarUrl,
        provider,
        providerKey: `${provider}Id`,
        providerId: id,
        username,
        name,
        emailVerified,
        lookup,
      });
      return passResult(newUser);
    } catch (err) {
      logger.error(`[${provider}Login]`, err);
      return cb(err);
    }
  };

module.exports = socialLogin;
