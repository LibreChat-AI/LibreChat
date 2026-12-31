const FacebookStrategy = require('passport-facebook').Strategy;
const { createOAuthStateStore, profileName, resolveOAuthCallbackUrl } = require('@librechat/api');
const socialLogin = require('./socialLogin');

const getProfileDetails = ({ profile }) => ({
  email: profile.emails?.[0]?.value,
  id: profile.id,
  avatarUrl: profile.photos?.[0]?.value,
  username: profile.displayName,
  name: profileName([profile.name?.givenName, profile.name?.familyName], profile.displayName),
  emailVerified: false, // The Graph profile email has no address-specific verification claim.
});

const facebookLogin = socialLogin('facebook', getProfileDetails);
const facebookAdminLogin = socialLogin('facebook', getProfileDetails, { existingUsersOnly: true });

const getFacebookConfig = (callbackURL) => ({
  clientID: process.env.FACEBOOK_CLIENT_ID,
  clientSecret: process.env.FACEBOOK_CLIENT_SECRET,
  callbackURL,
  proxy: true,
  scope: ['public_profile', 'email'],
  profileFields: ['id', 'email', 'name', 'displayName'],
});

/** @param {Omit<import('@librechat/api').OAuthStateStoreOptions, 'provider'>} stateOptions */
const facebookStrategy = (stateOptions) =>
  new FacebookStrategy(
    {
      ...getFacebookConfig(
        resolveOAuthCallbackUrl(
          process.env.DOMAIN_SERVER,
          process.env.FACEBOOK_CALLBACK_URL,
          '/oauth/facebook/callback',
        ),
      ),
      store: createOAuthStateStore({ ...stateOptions, provider: 'facebook' }),
    },
    facebookLogin,
  );

const facebookAdminStrategy = () =>
  new FacebookStrategy(
    getFacebookConfig(
      resolveOAuthCallbackUrl(
        process.env.DOMAIN_SERVER,
        undefined,
        '/api/admin/oauth/facebook/callback',
      ),
    ),
    facebookAdminLogin,
  );

module.exports = facebookStrategy;
module.exports.facebookAdminLogin = facebookAdminStrategy;
