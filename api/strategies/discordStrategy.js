const { Strategy: DiscordStrategy } = require('passport-discord');
const { createOAuthStateStore, resolveOAuthCallbackUrl } = require('@librechat/api');
const socialLogin = require('./socialLogin');

const getProfileDetails = ({ profile }) => {
  let avatarUrl;
  if (profile.avatar) {
    const format = profile.avatar.startsWith('a_') ? 'gif' : 'png';
    avatarUrl = `https://cdn.discordapp.com/avatars/${profile.id}/${profile.avatar}.${format}`;
  } else {
    const defaultAvatarNum = Number(profile.discriminator) % 5;
    avatarUrl = `https://cdn.discordapp.com/embed/avatars/${defaultAvatarNum}.png`;
  }

  return {
    email: profile.email,
    id: profile.id,
    avatarUrl,
    username: profile.username,
    name: profile.global_name,
    emailVerified: profile.verified === true,
  };
};

const discordLogin = socialLogin('discord', getProfileDetails);
const discordAdminLogin = socialLogin('discord', getProfileDetails, { existingUsersOnly: true });

const getDiscordConfig = (callbackURL) => ({
  clientID: process.env.DISCORD_CLIENT_ID,
  clientSecret: process.env.DISCORD_CLIENT_SECRET,
  callbackURL,
  scope: ['identify', 'email'],
  authorizationURL: 'https://discord.com/api/oauth2/authorize?prompt=none',
});

/** @param {Omit<import('@librechat/api').OAuthStateStoreOptions, 'provider'>} stateOptions */
const discordStrategy = (stateOptions) =>
  new DiscordStrategy(
    {
      ...getDiscordConfig(
        resolveOAuthCallbackUrl(
          process.env.DOMAIN_SERVER,
          process.env.DISCORD_CALLBACK_URL,
          '/oauth/discord/callback',
        ),
      ),
      store: createOAuthStateStore({ ...stateOptions, provider: 'discord' }),
    },
    discordLogin,
  );

const discordAdminStrategy = () =>
  new DiscordStrategy(
    getDiscordConfig(
      resolveOAuthCallbackUrl(
        process.env.DOMAIN_SERVER,
        undefined,
        '/api/admin/oauth/discord/callback',
      ),
    ),
    discordAdminLogin,
  );

module.exports = discordStrategy;
module.exports.discordAdminLogin = discordAdminStrategy;
