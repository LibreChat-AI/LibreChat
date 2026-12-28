import { logger } from '@librechat/data-schemas';
import type { Connection } from 'librechat-data-provider';
import type { StoredHook } from '@librechat/data-schemas';
import type { TokenStore } from '../provider';
import { gitHubTokenHooks, wantedHooks, targetsOf, eventsOf } from './hooks';
import { ReconcileStopped } from '../provider';
import { createTokenClient } from './token';

const ID = 'conn_00000000-0000-4000-8000-000000000001';
const ADDRESS = `https://chat.example.com/api/agents/events/in/github/${ID}`;
const TOKEN = 'github_pat_example';
const SECRET = 'hook-secret';

const connection: Connection = {
  id: ID,
  provider: 'github',
  kind: 'github_token',
  installation: ID,
  account: { id: '42', name: 'octocat' },
  status: 'active',
  createdBy: 'user-1',
};

type Call = { method: string; path: string; body?: Record<string, unknown> };

/**
 * GitHub's REST API for one account's token, as far as webhooks go: repository and organization
 * hooks held in memory, answered the way GitHub answers them. The token is fine-grained by
 * default: it holds Webhooks (read and write, unless `webhooks` says otherwise) and not
 * Administration, so a repository reads `permissions.admin: false` while its webhooks are
 * managed. `forbidden` targets refuse their webhooks with 403; `hidden` ones with 404, as GitHub
 * answers where the token may not see them; `absent` repositories do not exist. A refusal of
 * webhooks carries the headers GitHub sends with one: `X-Accepted-GitHub-Permissions` for a
 * fine-grained token, `X-OAuth-Scopes` and `X-Accepted-OAuth-Scopes` for a `classic` one.
 */
function fakeGitHub(
  options: {
    admin?: boolean;
    webhooks?: 'write' | 'read' | 'none';
    forbidden?: string[];
    hidden?: string[];
    absent?: string[];
    classic?: boolean;
    down?: boolean;
  } = {},
) {
  const hooks = new Map<
    string,
    Array<{ id: number; config: { url: string }; events: string[]; active: boolean }>
  >();
  const calls: Call[] = [];
  let next = 100;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  /** A refusal of a target's webhooks, with the headers GitHub names what was missing in. */
  const refuse = (status: number, organization: boolean, write: boolean) =>
    new Response(JSON.stringify({ message: status === 404 ? 'Not Found' : 'Forbidden' }), {
      status,
      headers: {
        'content-type': 'application/json',
        ...(options.classic
          ? {
              'x-oauth-scopes': 'repo, read:org',
              'x-accepted-oauth-scopes': organization
                ? 'admin:org_hook'
                : 'admin:repo_hook, read:repo_hook, repo, write:repo_hook',
            }
          : {
              'x-accepted-github-permissions': `${
                organization ? 'organization_hooks' : 'repository_hooks'
              }=${write ? 'write' : 'read'}`,
            }),
      },
    });
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = init?.method ?? 'GET';
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : undefined;
    calls.push({ method, path: url.pathname, ...(body && { body }) });
    if (options.down) throw new Error('connect ECONNREFUSED');
    if ((init?.headers as Record<string, string>).Authorization !== `Bearer ${TOKEN}`) {
      return json(401, { message: 'Bad credentials' });
    }
    if (url.pathname === '/user') return json(200, { id: 42, login: 'octocat' });
    if (url.pathname === '/repos/octo/widgets/collaborators/octocat/permission') {
      return json(200, { permission: 'write' });
    }
    const repo = /^\/repos\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (repo) {
      if (options.absent?.includes(`${repo[1]}/${repo[2]}`.toLowerCase())) {
        return json(404, { message: 'Not Found' });
      }
      return json(200, {
        id: 7,
        full_name: `${repo[1]}/${repo[2]}`,
        html_url: `https://github.com/${repo[1]}/${repo[2]}`,
        permissions: { admin: options.admin === true, push: true, pull: true },
      });
    }
    const match = /^\/(?:repos\/([^/]+\/[^/]+)|orgs\/([^/]+))\/hooks(?:\/(\d+))?$/.exec(
      url.pathname,
    );
    if (match == null) return json(404, { message: 'Not Found' });
    const target = (match[1] ?? match[2]).toLowerCase();
    const organization = match[2] != null;
    const write = method !== 'GET';
    if (options.absent?.includes(target)) return json(404, { message: 'Not Found' });
    if (options.hidden?.includes(target)) return refuse(404, organization, write);
    if (options.forbidden?.includes(target) || options.webhooks === 'none') {
      return refuse(403, organization, write);
    }
    if (options.webhooks === 'read' && write) return refuse(403, organization, write);
    const held = hooks.get(target) ?? [];
    hooks.set(target, held);
    const id = match[3] == null ? null : Number(match[3]);
    if (method === 'GET') {
      const page = Number(url.searchParams.get('page') ?? '1');
      const size = Number(url.searchParams.get('per_page') ?? '30');
      const slice = held.slice((page - 1) * size, page * size);
      const more = page * size < held.length;
      return new Response(JSON.stringify(slice), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          ...(more && { link: `<${url.origin}${url.pathname}?page=${page + 1}>; rel="next"` }),
        },
      });
    }
    if (method === 'POST') {
      const config = body?.config as { url: string };
      if (held.some((hook) => hook.config.url === config.url)) {
        return json(422, { message: 'Hook already exists on this repository' });
      }
      const made = {
        id: next++,
        config: { url: config.url },
        events: body?.events as string[],
        active: true,
      };
      held.push(made);
      return json(201, made);
    }
    const found = held.find((hook) => hook.id === id);
    if (found == null) return json(404, { message: 'Not Found' });
    if (method === 'PATCH') {
      found.events = body?.events as string[];
      found.active = body?.active !== false;
      const moved = (body?.config as { url?: string } | undefined)?.url;
      if (moved != null) found.config = { url: moved };
      return json(200, found);
    }
    held.splice(held.indexOf(found), 1);
    return new Response(null, { status: 204 });
  };
  return { fetch, hooks, calls };
}

function store(
  subscriptions: Array<{ events: string[]; repositories?: string[]; watch?: boolean }>,
  url = 'https://chat.example.com',
) {
  const saved: {
    hooks: StoredHook[];
    desired: number;
    applied: number;
    watched: string[];
    removing: boolean;
    finished: boolean;
    settled: number;
    removedAt?: Date;
    /** The deployment's address, when a test moves it. */
    base?: string;
  } = {
    hooks: [],
    desired: 0,
    applied: 0,
    watched: [],
    removing: false,
    finished: false,
    settled: 0,
  };
  const tokens: TokenStore = {
    held: async (id) =>
      id === ID && !saved.finished
        ? {
            connection: { ...connection, ...(saved.removing && { removing: true }) },
            token: TOKEN,
            secret: SECRET,
            hooks: saved.hooks,
            revision: saved.desired,
            ...(saved.removedAt && { removedAt: saved.removedAt }),
          }
        : null,
    settle: async (_id, hooks, revision) => {
      saved.settled += 1;
      saved.hooks = hooks;
      if (revision !== saved.desired) return false;
      saved.applied = revision;
      return true;
    },
    pending: async () =>
      !saved.finished && (saved.removing || saved.desired > saved.applied) ? [ID] : [],
    wanted: async () =>
      subscriptions.map(({ events, repositories, watch }) => ({
        events: events as never,
        watch: watch === true,
        ...(repositories && { filters: { repositories } }),
      })),
    watched: async () => saved.watched,
    ingress: (id) => `${saved.base ?? url}/api/agents/events/in/github/${id}`,
    finish: async () => {
      saved.finished = true;
    },
    tombstone: async () => {
      saved.removedAt = new Date();
    },
  };
  return { tokens, saved };
}

const open = (github: ReturnType<typeof fakeGitHub>, tokens: TokenStore, pages?: number) =>
  gitHubTokenHooks(
    createTokenClient(
      { host: 'github.com', timeoutMs: 1_000, ...(pages != null && { pages }) },
      github,
    ),
    tokens,
  );

describe('what a token connection needs webhooks for', () => {
  it('reads repositories and organizations from the repository filter, and events from the types', () => {
    expect(targetsOf({ repositories: ['Octo/Widgets', 'acme/*', '12345', 'bad name'] })).toEqual([
      'octo/widgets',
      'acme',
    ]);
    expect(targetsOf(undefined)).toEqual([]);
    expect(
      eventsOf([
        'github.pull_request_review.submitted',
        'github.check_suite.completed',
        'linear.issue.created',
      ] as never),
    ).toEqual(['pull_request_review', 'check_suite']);
    expect(
      wantedHooks([
        {
          events: ['github.check_suite.completed'] as never,
          watch: false,
          filters: { repositories: ['a/b'] },
        },
        {
          events: ['github.pull_request_review.submitted'] as never,
          watch: false,
          filters: { repositories: ['A/B', 'c/*'] },
        },
        { events: ['github.check_suite.completed'] as never, watch: false },
      ]),
    ).toEqual(
      new Map([
        ['a/b', ['check_suite', 'pull_request_review']],
        ['c', ['pull_request_review']],
      ]),
    );
  });
});

describe('reconciling a token connection webhooks', () => {
  it('uses one issue_comment webhook event for both kinds of comments', () => {
    expect(eventsOf(['github.issues.commented'])).toEqual(['issue_comment']);
    expect(eventsOf(['github.issue_comment.created', 'github.issues.commented'])).toEqual([
      'issue_comment',
    ]);
    expect(eventsOf(['github.unknown.created', '__proto__'])).toEqual([]);
  });

  it('delivers every event a watch can receive where a subscription lets its agent follow', () => {
    const watched = wantedHooks([
      {
        events: ['github.pull_request_review.submitted'] as never,
        watch: true,
        filters: { repositories: ['a/b'] },
      },
    ]).get('a/b');
    expect(watched).toEqual(
      expect.arrayContaining([
        'check_suite',
        'issue_comment',
        'pull_request',
        'pull_request_review',
        'pull_request_review_comment',
      ]),
    );
  });

  it('finds a webhook whose id was never learned by its address before letting it go', async () => {
    const github = fakeGitHub();
    const subs = [{ events: ['github.check_suite.completed'], repositories: ['octo/widgets'] }];
    const { tokens, saved } = store(subs);
    await open(github, tokens).reconcile(ID);
    // GitHub made it, but the answer was lost: stored without an id, as a failure.
    saved.hooks = [
      { target: 'octo/widgets', events: ['check_suite'], status: 'failed', error: 'unavailable' },
    ];
    subs[0].repositories = ['octo/gears'];
    await open(github, tokens).reconcile(ID);
    expect(github.hooks.get('octo/widgets')).toEqual([]);
  });

  it('finds a webhook whose answer was lost at the address it was made with, after the deployment moved', async () => {
    const github = fakeGitHub();
    const subs = [{ events: ['github.check_suite.completed'], repositories: ['octo/widgets'] }];
    const { tokens, saved } = store(subs);
    await open(github, tokens).reconcile(ID);
    // GitHub made it, but the answer was lost; then the deployment's address changed.
    saved.hooks = saved.hooks.map(({ id: _id, ...hook }) => ({
      ...hook,
      status: 'failed',
      error: 'unavailable',
    }));
    expect(saved.hooks[0].url).toBe(ADDRESS);
    saved.base = 'https://moved.example.com';
    saved.desired += 1;
    await open(github, tokens).reconcile(ID);
    // The same webhook, moved to the new address; none made twice.
    const held = github.hooks.get('octo/widgets') ?? [];
    expect(held).toHaveLength(1);
    expect(held[0].config.url).toBe(`https://moved.example.com/api/agents/events/in/github/${ID}`);
    expect(github.calls.filter((call) => call.method === 'POST')).toHaveLength(1);

    // And removal, with its id lost and the address moved again, finds it by what was recorded.
    saved.hooks = saved.hooks.map(({ id: _id, ...hook }) => hook);
    saved.base = 'https://third.example.com';
    saved.removing = true;
    await open(github, tokens).reconcile(ID);
    expect(github.hooks.get('octo/widgets')).toEqual([]);
    await open(github, tokens).reconcile(ID);
    expect(saved.finished).toBe(true);
  });

  it('turns a webhook back on that someone turned off at GitHub', async () => {
    const github = fakeGitHub();
    const { tokens } = store([
      { events: ['github.check_suite.completed'], repositories: ['octo/widgets'] },
    ]);
    await open(github, tokens).reconcile(ID);
    const [made] = github.hooks.get('octo/widgets') ?? [];
    made.active = false;
    await open(github, tokens).reconcile(ID);
    expect(made.active).toBe(true);
  });

  it('records a target before making its webhook, so a pass that stops before saving leaves it findable', async () => {
    const github = fakeGitHub();
    const { tokens, saved } = store([
      { events: ['github.check_suite.completed'], repositories: ['octo/widgets'] },
    ]);
    // The pass stops right after GitHub makes the webhook: the final save never happens.
    const stopping: TokenStore = {
      ...tokens,
      settle: async (id, hooks, revision) => {
        if (revision !== -1) throw new Error('stopped');
        return tokens.settle(id, hooks, revision);
      },
    };
    await expect(open(github, stopping).reconcile(ID)).rejects.toThrow('stopped');
    expect(saved.hooks).toEqual([
      { target: 'octo/widgets', url: ADDRESS, events: ['check_suite'], status: 'pending' },
    ]);
    // Withdrawn now: the webhook GitHub made is still found, by its address, and deleted.
    saved.removing = true;
    await expect(open(github, tokens).reconcile(ID)).resolves.toBe(true);
    expect(github.hooks.get('octo/widgets')).toEqual([]);
    // Kept as a tombstone until a later sweep finds nothing; only then removed.
    expect(saved.finished).toBe(false);
    await open(github, tokens).reconcile(ID);
    expect(saved.finished).toBe(true);
  });

  it('points an existing webhook at the address the deployment has now', async () => {
    const github = fakeGitHub();
    const subs = [{ events: ['github.check_suite.completed'], repositories: ['octo/widgets'] }];
    const first = store(subs);
    await open(github, first.tokens).reconcile(ID);
    const moved = store(subs, 'https://moved.example.com');
    moved.saved.hooks = first.saved.hooks;
    // The old address no longer finds it, but its stored id does, and it is pointed anew.
    await open(github, moved.tokens).reconcile(ID);
    expect(github.calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
    expect(github.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
  });

  it('keeps the webhook a live watch needs after the filters move elsewhere', async () => {
    const github = fakeGitHub();
    const subs = [
      { events: ['github.check_suite.completed'], repositories: ['octo/widgets'], watch: true },
    ];
    const { tokens, saved } = store(subs);
    const hooks = open(github, tokens);
    await hooks.reconcile(ID);
    saved.watched = ['Octo/Widgets#42'];
    subs[0].repositories = ['octo/gears'];
    await hooks.reconcile(ID);
    expect(saved.hooks.map((hook) => hook.target).sort()).toEqual(['octo/gears', 'octo/widgets']);
    expect(github.hooks.get('octo/widgets')).toHaveLength(1);
    // Once the watch ends, its repository's webhook goes.
    saved.watched = [];
    await hooks.reconcile(ID);
    expect(github.hooks.get('octo/widgets')).toEqual([]);
  });

  it('applies the revision wanted at its start, and leaves a change made during it for the next pass', async () => {
    const github = fakeGitHub();
    const subs = [{ events: ['github.check_suite.completed'], repositories: ['octo/widgets'] }];
    const { tokens, saved } = store(subs);
    saved.desired = 1;
    const hooks = open(github, tokens);
    // A change arrives while the pass asks GitHub: the pass's webhooks are kept, its revision is not
    // marked applied, and the connection stays behind for the next pass.
    const asking = github.fetch;
    let changed = false;
    const changing = {
      ...github,
      fetch: async (input: string, init?: RequestInit) => {
        if (!changed) {
          changed = true;
          saved.desired = 2;
          subs.push({ events: ['github.check_suite.completed'], repositories: ['octo/gears'] });
        }
        return asking(input, init);
      },
    };
    await open(changing, tokens).reconcile(ID);
    expect(saved.applied).toBe(0);
    await expect(tokens.pending(10)).resolves.toEqual([ID]);
    await hooks.reconcile(ID);
    expect(saved.applied).toBe(2);
    expect(saved.hooks.map((hook) => hook.target).sort()).toEqual(['octo/gears', 'octo/widgets']);
    await expect(tokens.pending(10)).resolves.toEqual([]);
  });

  it('removes a withdrawn connection: its webhooks by id or address first, then it, retried while GitHub is down', async () => {
    const github = fakeGitHub();
    const { tokens, saved } = store([
      { events: ['github.check_suite.completed'], repositories: ['octo/widgets'] },
    ]);
    await open(github, tokens).reconcile(ID);
    // The stored id was lost: the webhook is still found by its address.
    saved.hooks = saved.hooks.map(({ id: _id, ...hook }) => hook);
    saved.removing = true;
    const before = saved.settled;
    await expect(open(fakeGitHub({ down: true }), tokens).reconcile(ID)).resolves.toBe(false);
    expect(saved.finished).toBe(false);
    // Its turn moves to the back, so a removal that keeps failing cannot hold up the others.
    expect(saved.settled).toBe(before + 1);
    await expect(tokens.pending(10)).resolves.toEqual([ID]);
    await expect(open(github, tokens).reconcile(ID)).resolves.toBe(true);
    expect(github.hooks.get('octo/widgets')).toEqual([]);
    expect(saved.finished).toBe(false);
    // The sweep after the grace finds nothing left, and the connection goes.
    await expect(open(github, tokens).reconcile(ID)).resolves.toBe(true);
    expect(saved.finished).toBe(true);
  });

  it('finds a webhook an overlapping old leader made after the removal began, by the tombstone sweep', async () => {
    const github = fakeGitHub();
    const subs = [{ events: ['github.check_suite.completed'], repositories: ['octo/widgets'] }];
    const { tokens, saved } = store(subs);
    // The old leader recorded the target and is about to make its webhook when it loses the lead.
    saved.hooks = [{ target: 'octo/widgets', events: ['check_suite'], status: 'pending' }];
    saved.removing = true;
    // The new leader removes: nothing to delete yet, so it keeps a tombstone.
    await open(github, tokens).reconcile(ID);
    expect(saved.finished).toBe(false);
    // A concurrent disconnect must not finish the tombstone during its grace period.
    await open(github, tokens).reconcile(ID, undefined, 30_000);
    expect(saved.finished).toBe(false);
    // The old leader's create lands late.
    await github.fetch('https://api.github.com/repos/octo/widgets/hooks', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ name: 'web', events: ['check_suite'], config: { url: ADDRESS } }),
    });
    expect(github.hooks.get('octo/widgets')).toHaveLength(1);
    // The sweep after the grace finds it by address, deletes it, and keeps the tombstone once more.
    await open(github, tokens).reconcile(ID);
    expect(github.hooks.get('octo/widgets')).toEqual([]);
    expect(saved.finished).toBe(false);
    await open(github, tokens).reconcile(ID);
    expect(saved.finished).toBe(true);
  });

  it('stops changing anything the moment leadership is lost, and records nothing', async () => {
    const github = fakeGitHub();
    const { tokens, saved } = store([
      { events: ['github.check_suite.completed'], repositories: ['octo/widgets', 'octo/gears'] },
    ]);
    saved.desired = 1;
    let asked = 0;
    // Leading for the first change only.
    const guard = async () => ++asked <= 1;
    await expect(open(github, tokens).reconcile(ID, guard)).rejects.toThrow(ReconcileStopped);
    expect(github.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    expect(saved.applied).toBe(0);
  });

  it('reads every page of a target with more than a hundred webhooks before calling ours absent', async () => {
    const github = fakeGitHub();
    const { tokens } = store([
      { events: ['github.check_suite.completed'], repositories: ['octo/widgets'] },
    ]);
    await open(github, tokens).reconcile(ID);
    const held = github.hooks.get('octo/widgets') ?? [];
    const others = Array.from({ length: 120 }, (_, i) => ({
      id: 5000 + i,
      config: { url: `https://elsewhere.example.com/${i}` },
      events: ['push'],
      active: true,
    }));
    // Ours now sits on page two.
    github.hooks.set('octo/widgets', [...others, ...held]);
    github.calls.length = 0;
    await open(github, tokens).reconcile(ID);
    expect(github.calls.filter((call) => call.method === 'POST')).toEqual([]);
    expect(github.calls.filter((call) => call.method === 'GET')).toHaveLength(2);

    // A deployment that reads only one page stops there, and says so.
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    github.calls.length = 0;
    await open(github, tokens, 1).reconcile(ID);
    expect(github.calls.filter((call) => call.method === 'GET')).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('more webhooks than are read'), {
      pages: 1,
    });
    warn.mockRestore();
  });

  it('makes one webhook per target with the events its subscriptions need, signed and addressed', async () => {
    const github = fakeGitHub();
    const { tokens, saved } = store([
      { events: ['github.pull_request_review.submitted'], repositories: ['octo/widgets'] },
      { events: ['github.check_suite.completed'], repositories: ['octo/widgets', 'acme/*'] },
    ]);
    await expect(open(github, tokens).reconcile(ID)).resolves.toBe(true);
    const made = github.calls.filter((call) => call.method === 'POST');
    expect(made.map((call) => call.path).sort()).toEqual([
      '/orgs/acme/hooks',
      '/repos/octo/widgets/hooks',
    ]);
    expect(made[0].body).toMatchObject({
      name: 'web',
      active: true,
      config: { url: ADDRESS, content_type: 'json', secret: SECRET, insecure_ssl: '0' },
    });
    expect(saved.hooks).toEqual([
      {
        target: 'octo/widgets',
        id: expect.any(Number),
        url: ADDRESS,
        events: ['check_suite', 'pull_request_review'],
        status: 'active',
      },
      {
        target: 'acme',
        id: expect.any(Number),
        url: ADDRESS,
        events: ['check_suite'],
        status: 'active',
      },
    ]);
  });

  it('makes nothing twice: a second pass asks and changes nothing, and finds a lost id by address', async () => {
    const github = fakeGitHub();
    const { tokens, saved } = store([
      { events: ['github.check_suite.completed'], repositories: ['octo/widgets'] },
    ]);
    const hooks = open(github, tokens);
    await hooks.reconcile(ID);
    github.calls.length = 0;
    await hooks.reconcile(ID);
    expect(github.calls.map((call) => call.method)).toEqual(['GET']);
    // The stored id is lost: the webhook is found by its address and given its secret again.
    saved.hooks = saved.hooks.map(({ id: _id, ...hook }) => hook);
    github.calls.length = 0;
    await hooks.reconcile(ID);
    expect(github.calls.map((call) => call.method)).toEqual(['GET', 'PATCH']);
    expect(github.hooks.get('octo/widgets')).toHaveLength(1);
  });

  it('makes a webhook deleted at GitHub again, and changes one whose events changed', async () => {
    const github = fakeGitHub();
    const subs = [{ events: ['github.check_suite.completed'], repositories: ['octo/widgets'] }];
    const { tokens, saved } = store(subs);
    const hooks = open(github, tokens);
    await hooks.reconcile(ID);
    github.hooks.set('octo/widgets', []);
    await hooks.reconcile(ID);
    expect(github.hooks.get('octo/widgets')).toHaveLength(1);
    subs.push({ events: ['github.pull_request_review.submitted'], repositories: ['octo/widgets'] });
    await hooks.reconcile(ID);
    expect(github.hooks.get('octo/widgets')?.[0].events).toEqual([
      'check_suite',
      'pull_request_review',
    ]);
    expect(saved.hooks[0].status).toBe('active');
  });

  it('deletes a webhook no subscription needs, and every one when the connection is removed', async () => {
    const github = fakeGitHub();
    const subs = [
      { events: ['github.check_suite.completed'], repositories: ['octo/widgets', 'octo/gears'] },
    ];
    const { tokens, saved } = store(subs);
    const hooks = open(github, tokens);
    await hooks.reconcile(ID);
    subs[0].repositories = ['octo/widgets'];
    await hooks.reconcile(ID);
    expect(github.hooks.get('octo/gears')).toEqual([]);
    expect(saved.hooks.map((hook) => hook.target)).toEqual(['octo/widgets']);
    saved.removing = true;
    await expect(hooks.reconcile(ID)).resolves.toBe(true);
    expect(github.hooks.get('octo/widgets')).toEqual([]);
    await hooks.reconcile(ID);
    expect(saved.finished).toBe(true);
  });

  it('records what GitHub refuses by its reason, and keeps what it knew through an outage', async () => {
    const github = fakeGitHub({ forbidden: ['octo/locked'] });
    const subs = [
      { events: ['github.check_suite.completed'], repositories: ['octo/widgets', 'octo/locked'] },
    ];
    const { tokens, saved } = store(subs);
    await expect(open(github, tokens).reconcile(ID)).resolves.toBe(false);
    expect(saved.hooks.find((hook) => hook.target === 'octo/locked')).toEqual({
      target: 'octo/locked',
      url: ADDRESS,
      events: ['check_suite'],
      status: 'failed',
      error: 'forbidden',
      need: 'repository_hooks',
    });
    // A refusal is recorded and applied: nothing is retried until the subscriptions change.
    await expect(tokens.pending(10)).resolves.toEqual([]);
    const id = saved.hooks.find((hook) => hook.target === 'octo/widgets')?.id;
    saved.desired += 1;
    const down = fakeGitHub({ down: true });
    await expect(open(down, tokens).reconcile(ID)).resolves.toBe(false);
    expect(saved.hooks.find((hook) => hook.target === 'octo/widgets')).toEqual({
      target: 'octo/widgets',
      id,
      url: ADDRESS,
      events: ['check_suite'],
      status: 'failed',
      error: 'unavailable',
    });
    // GitHub being down leaves it behind, for the next pass to try again.
    await expect(tokens.pending(10)).resolves.toEqual([ID]);
  });

  it('refuses private repository events when hooks are visible but collaborator permissions are hidden', async () => {
    const { tokens } = store([]);
    const held = await tokens.held(ID);
    if (!held) throw new Error('Missing fixture');
    const linked = {
      ...tokens,
      held: async () => ({ ...held, connection: { ...connection, integration: 'acct_1' } }),
    };
    for (const source of [tokens, linked]) {
      const hooks = open(fakeGitHub(), source);
      await expect(hooks.check(ID, ['octo/private'], false)).resolves.toBe('ok');
      await expect(hooks.check(ID, ['octo/private'])).resolves.toBe('private_access');
    }
  });

  it('checks the token may manage the webhooks a subscription would need', async () => {
    const { tokens } = store([]);
    // A fine-grained token with Webhooks and without Administration: the repository reads
    // `admin: false`, and its webhooks are still the token's to manage.
    const scoped = fakeGitHub();
    await expect(open(scoped, tokens).check(ID, ['octo/widgets', 'acme'])).resolves.toBe('ok');
    // Without the Webhooks permission, refused whatever else the token holds, naming it.
    await expect(
      open(fakeGitHub({ webhooks: 'none', admin: true }), tokens).check(ID, ['octo/widgets']),
    ).resolves.toEqual({ code: 'forbidden', target: 'octo/widgets', need: 'repository_hooks' });
    // As GitHub answered the live test: webhooks a fine-grained token may not see are a 404,
    // as a missing repository is, with `X-Accepted-GitHub-Permissions: repository_hooks=read`.
    // Told apart by the repository itself.
    await expect(
      open(fakeGitHub({ hidden: ['octo/widgets'] }), tokens).check(ID, ['octo/widgets']),
    ).resolves.toEqual({ code: 'forbidden', target: 'octo/widgets', need: 'repository_hooks' });
    await expect(
      open(fakeGitHub({ absent: ['octo/gone'] }), tokens).check(ID, ['octo/gone']),
    ).resolves.toEqual({ code: 'missing', target: 'octo/gone' });
    await expect(
      open(fakeGitHub({ forbidden: ['acme'] }), tokens).check(ID, ['acme']),
    ).resolves.toEqual({ code: 'forbidden', target: 'acme', need: 'organization_hooks' });
    await expect(open(fakeGitHub({ down: true }), tokens).check(ID, ['acme'])).resolves.toBe(
      'unavailable',
    );
    // A connection whose token is not held is gone, not refused.
    await expect(open(fakeGitHub(), tokens).check('conn_unknown', ['acme'])).resolves.toBe('gone');
  });

  it("names a classic token's missing scope from GitHub's accepted scopes", async () => {
    const { tokens } = store([]);
    await expect(
      open(fakeGitHub({ classic: true, hidden: ['octo/widgets'] }), tokens).check(ID, [
        'octo/widgets',
      ]),
    ).resolves.toEqual({ code: 'forbidden', target: 'octo/widgets', need: 'admin:repo_hook' });
    await expect(
      open(fakeGitHub({ classic: true, forbidden: ['acme'] }), tokens).check(ID, ['acme']),
    ).resolves.toEqual({ code: 'forbidden', target: 'acme', need: 'admin:org_hook' });
  });

  it('records a webhook a read-only token may not make as forbidden, applied, without asking again', async () => {
    const github = fakeGitHub({ webhooks: 'read' });
    const { tokens, saved } = store([
      { events: ['github.check_suite.completed'], repositories: ['octo/widgets'] },
    ]);
    saved.desired = 1;
    // Reading webhooks is enough to save the subscription; making one is not.
    await expect(open(github, tokens).check(ID, ['octo/widgets'])).resolves.toBe('ok');
    await expect(open(github, tokens).reconcile(ID)).resolves.toBe(false);
    expect(saved.hooks).toEqual([
      expect.objectContaining({
        target: 'octo/widgets',
        status: 'failed',
        error: 'forbidden',
        need: 'repository_hooks',
      }),
    ]);
    // The refusal is what the connection's row shows, and it is not retried until something
    // changes: no pass keeps failing on it.
    expect(saved.applied).toBe(1);
    await expect(tokens.pending(10)).resolves.toEqual([]);
  });

  it('names the account a token belongs to, and refuses one GitHub does not accept', async () => {
    const { tokens } = store([]);
    const hooks = open(fakeGitHub(), tokens);
    await expect(hooks.account(TOKEN)).resolves.toEqual({
      ok: true,
      value: { id: '42', name: 'octocat' },
    });
    await expect(hooks.account('wrong')).resolves.toEqual({
      ok: false,
      error: { code: 'credential' },
    });
  });
});
