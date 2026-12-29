const { promisify } = require('node:util');
const githubStrategy = require('./githubStrategy');

jest.mock('~/models', () => ({ findUser: async () => null }));
jest.mock('~/server/services/Config', () => ({ getAppConfig: async () => ({}) }));
jest.mock('./process', () => ({ createSocialUser: async (user) => user }));

afterEach(() => jest.restoreAllMocks());

it('uses the GitHub primary email and its verification even when listed second', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    GITHUB_CLIENT_ID: 'test',
    GITHUB_CLIENT_SECRET: 'test',
    GITHUB_ENTERPRISE_BASE_URL: '',
    ALLOW_SOCIAL_REGISTRATION: 'true',
  });

  async function register(verified) {
    const strategy = githubStrategy({ secret: 'test' });
    const responses = {
      'https://api.github.com/user': { id: 42, login: 'alex', avatar_url: 'https://example.com/a' },
      'https://api.github.com/user/emails': [
        { email: 'other@example.com', primary: false, verified: !verified },
        { email: 'alex@example.com', primary: true, verified },
      ],
    };
    strategy._oauth2.get = (url, token, done) => done(null, JSON.stringify(responses[url]));
    const profile = await promisify(strategy.userProfile).call(strategy, 'token');
    return new Promise((resolve, reject) => {
      strategy._verify('token', null, {}, profile, (error, user) =>
        error ? reject(error) : resolve(user),
      );
    });
  }

  await expect(register(true)).resolves.toMatchObject({
    email: 'alex@example.com',
    emailVerified: true,
  });
  await expect(register(false)).rejects.toMatchObject({ code: 'auth_failed' });
});
