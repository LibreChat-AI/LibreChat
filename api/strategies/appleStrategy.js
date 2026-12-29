const jwt = require('jsonwebtoken');
const { logger } = require('@librechat/data-schemas');
const { Strategy: AppleStrategy } = require('passport-apple');
const {
  createOAuthStateStore,
  deferStateToStore,
  profileName,
  resolveOAuthCallbackUrl,
} = require('@librechat/api');
const socialLogin = require('./socialLogin');

/**
 * Extract profile details from the decoded idToken
 * @param {Object} params - Parameters from the verify callback
 * @param {string} params.idToken - The ID token received from Apple
 * @param {Object} params.profile - The profile object (may contain partial info)
 * @returns {Object} - The extracted user profile details
 */
const getProfileDetails = ({ idToken, profile }) => {
  if (!idToken) {
    logger.error('idToken is missing');
    throw new Error('idToken is missing');
  }

  const decoded = jwt.decode(idToken);

  if (!decoded || typeof decoded !== 'object') {
    logger.error('Failed to decode idToken');
    throw new Error('idToken is invalid');
  }

  return {
    email: decoded.email,
    id: decoded.sub,
    avatarUrl: null, // Apple does not provide an avatar URL
    username: decoded.email ? decoded.email.split('@')[0].toLowerCase() : `user_${decoded.sub}`,
    name:
      profileName([decoded.name?.firstName, decoded.name?.lastName], profile?.displayName) ?? null,
    emailVerified: decoded.email_verified === true || decoded.email_verified === 'true',
  };
};

// Initialize the social login handler for Apple
const appleLogin = socialLogin('apple', getProfileDetails);
const appleAdminLogin = socialLogin('apple', getProfileDetails, { existingUsersOnly: true });

const getAppleConfig = (callbackURL) => ({
  clientID: process.env.APPLE_CLIENT_ID,
  teamID: process.env.APPLE_TEAM_ID,
  callbackURL,
  keyID: process.env.APPLE_KEY_ID,
  privateKeyLocation: process.env.APPLE_PRIVATE_KEY_PATH,
  passReqToCallback: false,
});

/**
 * Apple returns with a cross-site form POST, so its state cookie must be `SameSite=None`.
 * @param {Omit<import('@librechat/api').OAuthStateStoreOptions, 'provider'>} stateOptions
 */
const appleStrategy = (stateOptions) => {
  const strategy = new AppleStrategy(
    {
      ...getAppleConfig(
        resolveOAuthCallbackUrl(
          process.env.DOMAIN_SERVER,
          process.env.APPLE_CALLBACK_URL,
          '/oauth/apple/callback',
        ),
      ),
      store: createOAuthStateStore({ ...stateOptions, provider: 'apple', crossSiteCallback: true }),
    },
    appleLogin,
  );
  deferStateToStore(strategy);
  return strategy;
};

const appleAdminStrategy = () =>
  new AppleStrategy(
    getAppleConfig(
      resolveOAuthCallbackUrl(
        process.env.DOMAIN_SERVER,
        undefined,
        '/api/admin/oauth/apple/callback',
      ),
    ),
    appleAdminLogin,
  );

module.exports = appleStrategy;
module.exports.appleAdminLogin = appleAdminStrategy;
module.exports.getProfileDetails = getProfileDetails;
