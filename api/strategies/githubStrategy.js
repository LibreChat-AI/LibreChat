const { Strategy: GitHubStrategy } = require('passport-github2');
const {
  createOAuthStateStore,
  getGitHubEmail,
  parseGitHubId,
  resolveOAuthCallbackUrl,
  wrapGitHubUserProfile,
} = require('@librechat/api');
const socialLogin = require('./socialLogin');

const getProfileDetails = ({ profile }) => ({
  ...getGitHubEmail(profile.emails),
  id: parseGitHubId(profile._json ? profile._json.id : profile.id),
  avatarUrl: profile.photos?.[0]?.value,
  username: profile.username,
  name: profile.displayName,
});

const githubLogin = socialLogin('github', getProfileDetails);
const githubAdminLogin = socialLogin('github', getProfileDetails, { existingUsersOnly: true });

const getGitHubConfig = (callbackURL) => ({
  clientID: process.env.GITHUB_CLIENT_ID,
  clientSecret: process.env.GITHUB_CLIENT_SECRET,
  callbackURL,
  proxy: false,
  scope: ['user:email'],
  allRawEmails: true,
  ...(process.env.GITHUB_ENTERPRISE_BASE_URL && {
    authorizationURL: `${process.env.GITHUB_ENTERPRISE_BASE_URL}/login/oauth/authorize`,
    tokenURL: `${process.env.GITHUB_ENTERPRISE_BASE_URL}/login/oauth/access_token`,
    userProfileURL: `${process.env.GITHUB_ENTERPRISE_BASE_URL}/api/v3/user`,
    userEmailURL: `${process.env.GITHUB_ENTERPRISE_BASE_URL}/api/v3/user/emails`,
    ...(process.env.GITHUB_ENTERPRISE_USER_AGENT && {
      userAgent: process.env.GITHUB_ENTERPRISE_USER_AGENT,
    }),
  }),
});

/** @param {Omit<import('@librechat/api').OAuthStateStoreOptions, 'provider'>} stateOptions */
const githubStrategy = (stateOptions) =>
  wrapGitHubUserProfile(
    new GitHubStrategy(
      {
        ...getGitHubConfig(
          resolveOAuthCallbackUrl(
            process.env.DOMAIN_SERVER,
            process.env.GITHUB_CALLBACK_URL,
            '/oauth/github/callback',
          ),
        ),
        store: createOAuthStateStore({ ...stateOptions, provider: 'github' }),
      },
      githubLogin,
    ),
  );

const githubAdminStrategy = () =>
  wrapGitHubUserProfile(
    new GitHubStrategy(
      getGitHubConfig(
        resolveOAuthCallbackUrl(
          process.env.DOMAIN_SERVER,
          undefined,
          '/api/admin/oauth/github/callback',
        ),
      ),
      githubAdminLogin,
    ),
  );

module.exports = githubStrategy;
module.exports.githubAdminLogin = githubAdminStrategy;
