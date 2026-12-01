/**
 * The GitHub App half of the fake git host, for the agent events scenarios.
 *
 * `fake-git-host-server.js` mounts these routes beside its pull request ones, so the app the
 * events config names (`endpoints.agents.events.github.host`) is reached on the same TLS host
 * and port. It answers what LibreChat's App client asks while binding an install, checking who
 * caused an event and reading a repository for a watch:
 *
 *   GET  /api/v3/app                                           the app's own page
 *   GET  /api/v3/app/installations/:id                         the account an install is on
 *   POST /api/v3/app/installations/:id/access_tokens           an installation token
 *   GET  /api/v3/user/installations                            the installs a user can reach
 *   GET  /api/v3/user/memberships/orgs/:org                     the user’s organization role
 *   GET  /api/v3/repos/:owner/:name                            a repository the install reads
 *   GET  /api/v3/repos/:owner/:name/installation               the install that holds it, or 404
 *   GET  /api/v3/repos/:owner/:name/collaborators/:login/permission
 *   GET  /api/v3/app/hook/deliveries                           no failed deliveries, ever
 *   POST /api/v3/repositories/:id/issues/:n/comments           an agent's answer, kept to read back
 *   POST /api/v3/repositories/:id/pulls/:n/comments/:c/replies  one under a review comment
 *   POST /login/oauth/access_token                             a user token for `CODE`
 *
 * Everything is fixed: one app, one install on one organization, one repository it holds, one
 * public repository it only reads (so a watch on it is refused, as GitHub sends no events from a
 * repository the install does not hold), and three accounts that may push to the held one. Any other account only reads, so a scenario picks its actor by
 * login. Nothing here checks the app's JWT: the fixture shows which questions LibreChat asks and
 * what it does with the answers, not GitHub's own authentication.
 */
const APP_SLUG = 'e2e-events';
const INSTALLATION = 4400;
const ACCOUNT = { id: 9001, login: 'example-org', type: 'Organization' };
const REPOSITORY = { id: 700100, name: 'example-org/widgets' };
/** Public: every installation token reads it, but no installation of the app holds it. */
const OUTSIDE = { id: 700200, name: 'example-org/public-docs' };
/** The accounts with write access; the payloads in `fixtures.helper.ts` name the same ones. */
const WRITERS = new Set(['example-author', 'example-reviewer', 'example-maintainer']);
/** The authorization code the fake redeems; any other is refused the way GitHub refuses one. */
const CODE = 'e2e-events-code';
const API = '/api/v3';
/** The comments posted back, oldest first, for a scenario to read through `/__comments`. */
const comments = [];

function installationRoute(method, rest) {
  if (rest === '' && method === 'GET') {
    return [200, { id: INSTALLATION, account: ACCOUNT, suspended_at: null }];
  }
  if (rest === '/access_tokens' && method === 'POST') {
    const expires = new Date(Date.now() + 3600000).toISOString();
    return [201, { token: 'ghs_e2eEventsInstallation', expires_at: expires }];
  }
  return null;
}

function repositoryRoute(host, rest) {
  if (rest === '/installation') {
    return [
      200,
      { id: INSTALLATION, account: ACCOUNT, repository_selection: 'all', suspended_at: null },
    ];
  }
  if (rest === '') {
    return [
      200,
      {
        id: REPOSITORY.id,
        full_name: REPOSITORY.name,
        private: true,
        html_url: `https://${host}/${REPOSITORY.name}`,
      },
    ];
  }
  const who = /^\/collaborators\/([^/]+)\/permission$/.exec(rest);
  if (who == null) {
    return null;
  }
  const login = decodeURIComponent(who[1]);
  return [200, { permission: WRITERS.has(login) ? 'write' : 'read', user: { login } }];
}

/** A comment posted on the held repository: kept as GitHub would show it, by its target. */
function commentRoute(rest, raw) {
  const posted =
    /^\/repositories\/(\d+)\/issues\/(\d+)\/comments$/.exec(rest) ??
    /^\/repositories\/(\d+)\/pulls\/(\d+)\/comments\/(\d+)\/replies$/.exec(rest);
  if (posted == null) {
    return null;
  }
  if (Number(posted[1]) !== REPOSITORY.id) {
    return [404, { message: 'Not Found' }];
  }
  let body;
  try {
    body = JSON.parse(raw ?? '').body;
  } catch {
    body = undefined;
  }
  if (typeof body !== 'string') {
    return [422, { message: 'Validation Failed' }];
  }
  comments.push({
    repo: REPOSITORY.name,
    number: Number(posted[2]),
    ...(posted[3] != null && { thread: Number(posted[3]) }),
    body,
  });
  return [201, { id: comments.length }];
}

/**
 * The answer to one request as `[status, body]`, or `null` when it is not the app's to answer.
 * `form` is the parsed body of a form post, when there was one; `raw` is the body as sent.
 */
function appRoute({ host, method, url, form, raw }) {
  const path = url.pathname;
  if (path === '/login/oauth/access_token' && method === 'POST') {
    return form?.get('code') === CODE
      ? [200, { access_token: 'ghu_e2eEventsUser', token_type: 'bearer', scope: '' }]
      : [200, { error: 'bad_verification_code' }];
  }
  if (!path.startsWith(API)) {
    return null;
  }
  const rest = path.slice(API.length);
  if (rest.startsWith('/repositories/') && method === 'POST') {
    return commentRoute(rest, raw);
  }
  if (rest === '/app' && method === 'GET') {
    return [200, { id: 1, slug: APP_SLUG, html_url: `https://${host}/github-apps/${APP_SLUG}` }];
  }
  if (rest === '/app/hook/deliveries' && method === 'GET') {
    return [200, []];
  }
  if (rest === '/user/installations' && method === 'GET') {
    return [200, { total_count: 1, installations: [{ id: INSTALLATION, account: ACCOUNT }] }];
  }
  if (rest === `/user/memberships/orgs/${ACCOUNT.login}` && method === 'GET') {
    return [200, { state: 'active', role: 'admin', organization: ACCOUNT }];
  }
  const install = `/app/installations/${INSTALLATION}`;
  if (rest.startsWith(install)) {
    return installationRoute(method, rest.slice(install.length));
  }
  const repo = `/repos/${REPOSITORY.name}`;
  if (rest.startsWith(repo) && method === 'GET') {
    return repositoryRoute(host, rest.slice(repo.length));
  }
  if (rest === `/repos/${OUTSIDE.name}` && method === 'GET') {
    const page = `https://${host}/${OUTSIDE.name}`;
    return [200, { id: OUTSIDE.id, full_name: OUTSIDE.name, private: false, html_url: page }];
  }
  return null;
}

module.exports = {
  appRoute,
  comments,
  APP_SLUG,
  INSTALLATION,
  ACCOUNT,
  REPOSITORY,
  OUTSIDE,
  WRITERS,
  CODE,
};
