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
 *   GET  /api/v3/repos/:owner/:name/issues/:n                  what the signed-in user sees; 404 is hidden
 *   GET  /api/v3/repositories/:id/issues/:n                    the same, by the repository's id
 *   GET  /api/v3/repos/:owner/:name/installation               the install that holds it, or 404
 *   GET  /api/v3/repos/:owner/:name/collaborators/:login/permission
 *   GET  /api/v3/app/hook/deliveries                           no failed deliveries, ever
 *   POST /api/v3/repositories/:id/issues/:n/comments           an agent's answer, kept to read back
 *   POST /api/v3/repositories/:id/pulls/:n/comments/:c/replies  one under a review comment
 *   POST /login/oauth/access_token                             a user token for `CODE`
 *
 * And what a GitHub token connection asks with an account's own token. `TOKEN` is fine-grained
 * with Webhooks (read and write) and without Administration, as the connect form asks for: the
 * repository reads `permissions.admin: false` and its webhooks are still the token's to manage.
 * `TOKEN_WITHOUT_WEBHOOKS` is the same account's token without Webhooks, refused on every hook:
 *
 *   GET    /api/v3/user                                        the account the token is
 *   GET    /api/v3/repos/:owner/:name/hooks?per_page&page      its webhooks, paged with `Link`
 *   POST   /api/v3/repos/:owner/:name/hooks                    makes one; 422 for an address held
 *   PATCH  /api/v3/repos/:owner/:name/hooks/:id                changes one
 *   DELETE /api/v3/repos/:owner/:name/hooks/:id                deletes one
 *   GET    /__hooks                                            every webhook made, with its secret
 *   DELETE /__hooks                                            forgets them, between scenarios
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
/** What it redeems the code for: the token of a person who connected their account. */
const USER_TOKEN = 'ghu_e2eEventsUser';
const API = '/api/v3';
/** The comments posted back, oldest first, for a scenario to read through `/__comments`. */
const comments = [];
/** The account's own token a token connection is added with; any other is refused as GitHub does. */
const TOKEN = 'ghp_e2eEventsAccountToken';
const TOKEN_WITHOUT_WEBHOOKS = 'ghp_e2eEventsTokenWithoutWebhooks';
const ACCOUNT_USER = { id: 5103, login: 'example-maintainer' };
/** Webhooks made on the held repository, in order. */
const hooks = [];
let nextHook = 1;

function hookRoute({ host, method, url, json, rest, token }) {
  if (token === TOKEN_WITHOUT_WEBHOOKS) {
    // As GitHub answered the live test: 404, naming the permission it would have accepted.
    return [
      404,
      { message: 'Not Found' },
      {
        'x-accepted-github-permissions': `repository_hooks=${method === 'GET' ? 'read' : 'write'}`,
      },
    ];
  }
  if (token !== TOKEN) {
    return [401, { message: 'Bad credentials' }];
  }
  const id = rest === '' ? null : Number(rest.slice(1));
  if (rest === '' && method === 'GET') {
    const size = Number(url.searchParams.get('per_page') ?? '30');
    const page = Number(url.searchParams.get('page') ?? '1');
    const slice = hooks.slice((page - 1) * size, page * size);
    const more = page * size < hooks.length;
    const next = `https://${host}${url.pathname}?per_page=${size}&page=${page + 1}`;
    return [200, slice, more ? { link: `<${next}>; rel="next"` } : {}];
  }
  if (rest === '' && method === 'POST') {
    const address = json?.config?.url;
    if (hooks.some((hook) => hook.config.url === address)) {
      return [422, { message: 'Validation Failed', errors: [{ message: 'Hook already exists' }] }];
    }
    const made = {
      id: nextHook++,
      active: json?.active !== false,
      events: json?.events ?? [],
      config: { ...json?.config },
    };
    hooks.push(made);
    return [201, made];
  }
  const found = hooks.find((hook) => hook.id === id);
  if (found == null) {
    return [404, { message: 'Not Found' }];
  }
  if (method === 'PATCH') {
    found.events = json?.events ?? found.events;
    found.active = json?.active !== false;
    found.config = { ...found.config, ...json?.config };
    return [200, found];
  }
  if (method === 'DELETE') {
    hooks.splice(hooks.indexOf(found), 1);
    return [204, null];
  }
  return null;
}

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

/** An item as the signed-in user sees it, who may not see number 404. A pull request reads so too. */
function itemRoute(host, number, token) {
  if (token !== USER_TOKEN || number === '404') {
    return [404, { message: 'Not Found' }];
  }
  const page = `https://${host}/${REPOSITORY.name}/pull/${number}`;
  return [200, { number: Number(number), html_url: page }];
}

function repositoryRoute(host, rest, token) {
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
        // A token scoped to webhooks holds no Administration: GitHub reads that as `admin: false`.
        permissions: { admin: false, push: true, pull: true },
      },
    ];
  }
  const item = /^\/issues\/(\d+)$/.exec(rest);
  if (item != null) {
    return itemRoute(host, item[1], token);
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
function appRoute({ host, method, url, form, json, raw, token }) {
  const path = url.pathname;
  if (path === '/__hooks') {
    if (method === 'DELETE') {
      hooks.length = 0;
      return [200, { ok: true }];
    }
    return method === 'GET' ? [200, hooks] : null;
  }
  if (path === '/login/oauth/access_token' && method === 'POST') {
    return form?.get('code') === CODE
      ? [200, { access_token: USER_TOKEN, token_type: 'bearer', scope: '' }]
      : [200, { error: 'bad_verification_code' }];
  }
  if (!path.startsWith(API)) {
    return null;
  }
  const rest = path.slice(API.length);
  // By the repository's id, as a followed item is asked about before each turn.
  const byId = `/repositories/${REPOSITORY.id}/issues/`;
  if (rest.startsWith(byId) && method === 'GET') {
    return itemRoute(host, rest.slice(byId.length), token);
  }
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
  if (rest === '/user' && method === 'GET') {
    return token === TOKEN || token === TOKEN_WITHOUT_WEBHOOKS
      ? [200, ACCOUNT_USER]
      : [401, { message: 'Bad credentials' }];
  }
  const hooksPath = `/repos/${REPOSITORY.name}/hooks`;
  if (rest === hooksPath || rest.startsWith(`${hooksPath}/`)) {
    return hookRoute({ host, method, url, json, rest: rest.slice(hooksPath.length), token });
  }
  const install = `/app/installations/${INSTALLATION}`;
  if (rest.startsWith(install)) {
    return installationRoute(method, rest.slice(install.length));
  }
  const repo = `/repos/${REPOSITORY.name}`;
  if (rest.startsWith(repo) && method === 'GET') {
    return repositoryRoute(host, rest.slice(repo.length), token);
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
  TOKEN,
  TOKEN_WITHOUT_WEBHOOKS,
};
