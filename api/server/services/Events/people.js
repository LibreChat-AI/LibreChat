const {
  createPeople,
  createProviders,
  createGitHubAccounts,
  createProxyAwareFetch,
  createIntegrationPullRequestToken,
  createPullRequestUserTokenFromEnv,
} = require('@librechat/api');
const { getAppConfig } = require('~/server/services/Config/app');
const integrations = require('~/server/services/Integrations');
const db = require('~/models');

const fetchFn = createProxyAwareFetch();

// Thin wiring over the TypeScript implementation in packages/api: what a provider shows a person
// themselves, asked with the account they connected here for pull requests.
module.exports = createPeople({
  getAppConfig,
  env: process.env,
  providers: createProviders({ fetch: fetchFn }),
  accounts: {
    github: createGitHubAccounts({
      getAppConfig,
      env: process.env,
      token: createIntegrationPullRequestToken({
        service: integrations.service,
        env: process.env,
        fallback: createPullRequestUserTokenFromEnv({ store: db, fetchFn, env: process.env }),
      }),
    }),
  },
  person: (id) => db.getUserById(id, 'role tenantId idOnTheSource'),
});
