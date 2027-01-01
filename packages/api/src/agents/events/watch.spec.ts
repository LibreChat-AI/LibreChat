import mongoose from 'mongoose';
import { generateKeyPairSync } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createWatches } from '@librechat/data-schemas';
import type { ListedWatch, Subscription, Watch } from 'librechat-data-provider';
import type { Watches, IUser } from '@librechat/data-schemas';
import type { AgentContinueTriggerEnvelope } from '~/agents/triggers/envelope';
import type { AgentTriggerDispatchContext } from '~/agents/triggers/dispatch';
import type { App, Repository, Reply } from './github/app';
import type { PullRequestFetch } from '~/pulls/shared';
import type { LocateQuestion } from './locate';
import type { ServerRequest } from '~/types';
import type { WatchToolDeps } from './watch';
import {
  allowsWatching,
  watchPullRequest,
  unwatchPullRequest,
  createWatchTools,
  createWatchHandlers,
  createWatchToolHost,
  createWatchContinueResolver,
  CLAIM_PENDING_MS,
} from './watch';
import {
  gitHubWatching,
  gitHubItemLabel,
  parseGitHubItem,
  parsePullRequest,
  pullRequestLabel,
} from './github/watch';
import { SUBSCRIPTION_SOURCE } from '~/agents/authority/context';
import { createRunSecrets } from '~/agents/host/secret';
import { withRunTicket } from '~/agents/host/context';
import { GitHubError, createApp } from './github/app';
import { createProviders } from './providers';
import { itemKey } from './item';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const DB_SETUP_TIMEOUT_MS = 60_000;
const OWNER = new mongoose.Types.ObjectId().toString();
const OTHER = new mongoose.Types.ObjectId().toString();
const AGENT = 'agent_root';
const CONVO = 'convo_1';
const REPO_ID = 700100;

let server: MongoMemoryServer;
let watches: Watches;

const subscription = (overrides: Partial<Subscription> = {}): Subscription => ({
  id: 'sub_1',
  user: OWNER,
  connection: 'conn_1',
  agentId: AGENT,
  events: ['github.pull_request_review.submitted'],
  target: 'new',
  prompt: 'Read it.',
  actors: 'any',
  bots: false,
  enabled: true,
  watch: true,
  revision: 0,
  ...overrides,
});

/** An App whose only answer is a repository lookup, by `owner/name`. */
function app(answers: Record<string, Reply<Repository> | Error>): App {
  return {
    access: jest.fn(),
    about: jest.fn(),
    installation: jest.fn(),
    owns: jest.fn(),
    repository: jest.fn(async (_installation: number, repo: string) => {
      const answer = answers[repo] ?? { ok: false, error: { code: 'missing' } };
      if (answer instanceof Error) throw answer;
      return answer;
    }),
  } as unknown as App;
}

const found = (name = 'Example-Org/Widgets'): Reply<Repository> => ({
  ok: true,
  value: { id: REPO_ID, name, url: `https://github.com/${name}` },
});

/** The tools' reader as the registry builds it: GitHub's, over an App client on `host`. */
function refer(client: App | null, host = 'github.com'): WatchToolDeps['refer'] {
  return async (input) => {
    const reference = pullRequestLabel(input, host);
    if (reference == null) return null;
    return {
      reference,
      provider: 'github',
      ...(client != null && { watch: gitHubWatching(client) }),
    };
  };
}

function deps(overrides: Partial<WatchToolDeps> = {}): WatchToolDeps {
  const client = app({ 'example-org/widgets': found() });
  return {
    owner: { id: OWNER },
    agentId: AGENT,
    conversationId: CONVO,
    subscriptions: [subscription()],
    connection: async (id) => ({ id, status: 'active', installation: '4400' }),
    refer: refer(client),
    watches,
    settings: async () => ({ max: 5, ttlMs: 14 * 24 * 60 * 60 * 1000 }),
    ...overrides,
  };
}

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  watches = createWatches(mongoose);
  await mongoose.models.AgentEventWatch.deleteMany({});
});

describe('parsePullRequest', () => {
  it.each([
    ['example-org/widgets#42', { repo: 'example-org/widgets', number: 42 }],
    ['https://github.com/example-org/widgets/pull/42', { repo: 'example-org/widgets', number: 42 }],
    [
      'https://github.com/example-org/widgets/pull/42/files#diff',
      { repo: 'example-org/widgets', number: 42 },
    ],
    ['  example-org/widgets#42  ', { repo: 'example-org/widgets', number: 42 }],
  ])('reads %s', (input, expected) => {
    expect(parsePullRequest(input)).toEqual(expected);
  });

  it.each([
    'example-org/widgets',
    'example-org/widgets#0',
    'http://github.com/example-org/widgets/pull/42',
    'https://evil.example/example-org/widgets/pull/42',
    'https://github.com/example-org/widgets/issues/42',
    '../widgets#42',
    'example-org/..#42',
    'not a reference',
  ])('refuses %s', (input) => {
    expect(parsePullRequest(input)).toBeNull();
  });

  it("reads a page on the deployment's own GitHub host", () => {
    expect(parsePullRequest('https://ghe.example.com/a/b/pull/3', 'ghe.example.com')).toEqual({
      repo: 'a/b',
      number: 3,
    });
  });
});

describe('allowsWatching', () => {
  it('needs the subscription on, allowing watching, and on this agent', () => {
    expect(allowsWatching(subscription(), AGENT)).toBe(true);
    expect(allowsWatching(subscription({ enabled: false }), AGENT)).toBe(false);
    expect(allowsWatching(subscription({ watch: false }), AGENT)).toBe(false);
    expect(allowsWatching(subscription(), 'agent_other')).toBe(false);
  });
});

describe('watchPullRequest', () => {
  it("stores a watch keyed by the repository's id, under the first subscription whose connection holds it", async () => {
    const answer = await watchPullRequest(deps(), 'example-org/widgets#42');
    expect(answer).toMatchObject({
      status: 'watching',
      pullRequest: 'Example-Org/Widgets#42',
      url: 'https://github.com/Example-Org/Widgets/pull/42',
      renewed: false,
    });
    const [stored] = await watches.list(OWNER, CONVO);
    expect(stored).toMatchObject({
      item: itemKey({ provider: 'github', kind: 'pr', repo: REPO_ID, number: 42 }),
      subscription: 'sub_1',
      connection: 'conn_1',
      agentId: AGENT,
    });
  });

  it('renews a watch asked for twice', async () => {
    await watchPullRequest(deps(), 'example-org/widgets#42');
    const again = await watchPullRequest(deps(), 'https://github.com/example-org/widgets/pull/42');
    expect(again).toMatchObject({ status: 'watching', renewed: true });
    expect(await watches.list(OWNER, CONVO)).toHaveLength(1);
  });

  it('tries the next connection when one does not hold the repository', async () => {
    const blind = app({});
    const seeing = app({ 'example-org/widgets': found() });
    const answer = await watchPullRequest(
      deps({
        subscriptions: [
          subscription({ id: 'sub_a', connection: 'conn_a' }),
          subscription({ id: 'sub_b', connection: 'conn_b' }),
        ],
        refer: refer({
          ...blind,
          repository: (installation: number, repo: string) =>
            installation === 2
              ? seeing.repository(installation, repo)
              : blind.repository(installation, repo),
        } as App),
        connection: async (id) => ({
          id,
          status: 'active',
          installation: id === 'conn_a' ? '1' : '2',
        }),
      }),
      'example-org/widgets#42',
    );
    expect(answer).toMatchObject({ status: 'watching' });
    expect((await watches.list(OWNER, CONVO))[0].subscription).toBe('sub_b');
  });

  it.each([
    ['an unreadable reference', 'widgets', {}, 'invalid'],
    ['a repository no connection holds', 'example-org/secret#1', {}, 'not_accessible'],
  ])('refuses %s', async (_label, input, _overrides, reason) => {
    expect(await watchPullRequest(deps(), input)).toEqual({ status: 'refused', reason });
    expect(await watches.list(OWNER, CONVO)).toEqual([]);
  });

  it('refuses through a suspended connection', async () => {
    const answer = await watchPullRequest(
      deps({ connection: async (id) => ({ id, status: 'suspended', installation: '4400' }) }),
      'example-org/widgets#42',
    );
    expect(answer).toEqual({ status: 'refused', reason: 'not_accessible' });
  });

  it('reads a pull request while its provider is not configured, and follows nothing', async () => {
    const unset = deps({ refer: refer(null) });
    expect(await watchPullRequest(unset, 'example-org/widgets#42')).toEqual({
      status: 'refused',
      reason: 'not_accessible',
    });
    expect(await watchPullRequest(unset, 'not a pull request')).toEqual({
      status: 'refused',
      reason: 'invalid',
    });
    expect(await watches.list(OWNER, CONVO)).toEqual([]);
  });

  it('answers unavailable, and stores nothing, when GitHub cannot be asked', async () => {
    const answer = await watchPullRequest(
      deps({
        refer: refer(app({ 'example-org/widgets': new GitHubError('network') })),
      }),
      'example-org/widgets#42',
    );
    expect(answer).toEqual({ status: 'refused', reason: 'unavailable' });
    expect(await watches.list(OWNER, CONVO)).toEqual([]);
  });

  it('refuses once the conversation follows as many pull requests as it may', async () => {
    const limited = deps({ settings: async () => ({ max: 1, ttlMs: 60_000 }) });
    const client = app({
      'example-org/widgets': found(),
      'example-org/other': found('example-org/other'),
    });
    await watchPullRequest({ ...limited, refer: refer(client) }, 'example-org/widgets#1');
    const answer = await watchPullRequest(
      { ...limited, refer: refer(client) },
      'example-org/widgets#2',
    );
    expect(answer).toEqual({ status: 'refused', reason: 'limit' });
  });
});

describe('what GitHub items can be followed', () => {
  it('reads an issue as well as a pull request, but `watch` takes pull requests alone', () => {
    const issue = 'https://github.com/example-org/widgets/issues/7';
    expect(parseGitHubItem(issue)).toEqual({
      repo: 'example-org/widgets',
      number: 7,
      kind: 'issue',
    });
    expect(gitHubItemLabel(issue)).toBe('example-org/widgets#7');
    expect(pullRequestLabel(issue)).toBeNull();
    expect(parseGitHubItem('example-org/widgets#7')).toEqual({
      repo: 'example-org/widgets',
      number: 7,
    });
    expect(parseGitHubItem('https://github.com/example-org/widgets/wiki/7')).toBeNull();
  });

  it('keeps an issue apart from a pull request, with its own page', async () => {
    const watching = gitHubWatching(app({ 'example-org/widgets': found() }));
    expect(await watching.find('4400', 'example-org/widgets#7', 'issue')).toEqual({
      ok: true,
      value: {
        item: `github:issue:${REPO_ID}#7`,
        label: 'Example-Org/Widgets#7',
        url: 'https://github.com/Example-Org/Widgets/issues/7',
      },
    });
  });
});

describe('watchPullRequest through GitHub', () => {
  const KEY = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs1', format: 'pem' })
    .toString();
  const reply = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  /** GitHub's answer to `GET /repos/{owner}/{repo}/installation` naming an installation. */
  const holder = (id: number, selection: 'all' | 'selected') => () =>
    reply({
      id,
      account: { id: 9001, login: 'example-org', type: 'Organization' },
      repository_selection: selection,
      suspended_at: null,
    });
  const notFound = () => reply({ message: 'Not Found' }, 404);

  /**
   * The registry's reader over a real app client. The repository is public: every installation
   * token reads it, and only `lookup` says which installation holds it.
   */
  function github(lookup: () => Response): WatchToolDeps['refer'] {
    const fetch: PullRequestFetch = async (url, init) => {
      if (init?.method === 'POST') {
        const expires = new Date(Date.now() + 3_600_000).toISOString();
        return reply({ token: 'ghs_watch', expires_at: expires }, 201);
      }
      if (url.endsWith('/repos/example-org/widgets/installation')) return lookup();
      if (url.endsWith('/repos/example-org/widgets')) {
        return reply({
          id: REPO_ID,
          full_name: 'Example-Org/Widgets',
          private: false,
          html_url: 'https://github.com/Example-Org/Widgets',
        });
      }
      return notFound();
    };
    const config = { id: 'Iv1.example', key: KEY, host: 'github.com', timeoutMs: 10_000 };
    return refer(createApp(config, { fetch }));
  }

  it("follows a pull request in a repository the connection's installation holds", async () => {
    const answer = await watchPullRequest(
      deps({ refer: github(holder(4400, 'all')) }),
      'example-org/widgets#42',
    );
    expect(answer).toMatchObject({ status: 'watching', pullRequest: 'Example-Org/Widgets#42' });
    expect(await watches.list(OWNER, CONVO)).toHaveLength(1);
  });

  it.each([
    ['a public repository no installation of the app holds', notFound],
    ['a repository the installation was not given among its chosen ones', notFound],
    ['a repository another installation of the app holds', holder(5500, 'selected')],
  ])('refuses %s as not accessible, and stores nothing', async (_name, lookup) => {
    const answer = await watchPullRequest(
      deps({ refer: github(lookup) }),
      'example-org/widgets#42',
    );
    expect(answer).toEqual({ status: 'refused', reason: 'not_accessible' });
    expect(await watches.list(OWNER, CONVO)).toEqual([]);
  });

  it('answers unavailable when GitHub cannot say which installation holds it', async () => {
    const answer = await watchPullRequest(
      deps({ refer: github(() => reply({ message: 'Server Error' }, 502)) }),
      'example-org/widgets#42',
    );
    expect(answer).toEqual({ status: 'refused', reason: 'unavailable' });
    expect(await watches.list(OWNER, CONVO)).toEqual([]);
  });
});

describe('unwatchPullRequest', () => {
  it('stops following by the reference, whatever its case', async () => {
    await watchPullRequest(deps(), 'example-org/widgets#42');
    expect(await unwatchPullRequest(deps(), 'EXAMPLE-ORG/widgets#42')).toEqual({
      status: 'stopped',
      pullRequest: 'Example-Org/Widgets#42',
    });
    expect(await watches.list(OWNER, CONVO)).toEqual([]);
    expect(await unwatchPullRequest(deps(), 'example-org/widgets#42')).toEqual({
      status: 'refused',
      reason: 'not_watching',
    });
  });
});

describe('createWatchTools', () => {
  it('offers nothing without a subscription that allows watching', () => {
    expect(createWatchTools(deps({ subscriptions: [] }))).toBeUndefined();
  });

  it('offers watch and unwatch, answering as JSON', async () => {
    const tools = createWatchTools(deps());
    expect(tools?.map((entry) => entry.name)).toEqual(['watch', 'unwatch']);
    const result = await tools?.[0].invoke({ pullRequest: 'example-org/widgets#42' });
    expect(JSON.parse(String(result))).toMatchObject({ status: 'watching' });
  });
});

describe('createWatchToolHost', () => {
  const user = { id: OWNER } as Pick<IUser, 'id' | 'tenantId'>;
  const host = (overrides: Record<string, unknown> = {}) => {
    const list = jest.fn(async () => [
      subscription(),
      subscription({ id: 'sub_off', enabled: false }),
    ]);
    return {
      list,
      resolve: createWatchToolHost({
        getAppConfig: async () => ({ endpoints: { agents: { events: { enabled: true } } } }),
        env: {},
        subscriptions: { list } as never,
        connections: { get: jest.fn() } as never,
        watches,
        providers: createProviders({ fetch: jest.fn() as never }),
        ...overrides,
      }),
    };
  };

  it('reads nothing and offers nothing while events are off', async () => {
    const { list, resolve } = host({ getAppConfig: async () => ({}) });
    expect(await resolve({ user, agentId: AGENT, conversationId: CONVO })).toBeUndefined();
    expect(list).not.toHaveBeenCalled();
  });

  it('offers nothing outside a conversation', async () => {
    const { list, resolve } = host();
    expect(await resolve({ user, agentId: AGENT, conversationId: 'new' })).toBeUndefined();
    expect(await resolve({ user, agentId: AGENT })).toBeUndefined();
    expect(list).not.toHaveBeenCalled();
  });

  it('offers the tools for the agent when a subscription allows watching', async () => {
    const { list, resolve } = host();
    const run = await resolve({ user, agentId: AGENT, conversationId: CONVO });
    expect(run?.agentId).toBe(AGENT);
    expect(run?.tools.map((entry) => entry.name)).toEqual(['watch', 'unwatch']);
    expect(list).toHaveBeenCalledWith(OWNER, AGENT);
  });

  it('leaves a subscription the agent made to `subscribe`', async () => {
    const list = jest.fn(async () => [subscription({ madeBy: 'agent' })]);
    const { resolve } = host({ subscriptions: { list } });
    expect(await resolve({ user, agentId: AGENT, conversationId: CONVO })).toBeUndefined();
    expect(list).toHaveBeenCalled();
  });

  it('watches only through a connection shared with the owner', async () => {
    const client = app({ 'example-org/widgets': found() });
    const connection = { id: 'conn_1', status: 'active', installation: '4400', resourceId: 'r1' };
    const usable = jest.fn(async () => false);
    const { resolve } = host({
      connections: { get: jest.fn(async () => connection) },
      providers: { refer: async (input: string) => refer(client)(input) },
      usable,
    });
    const owner = { id: OWNER, role: 'USER', tenantId: undefined } as Pick<
      IUser,
      'id' | 'tenantId' | 'role'
    >;
    const run = await resolve({ user: owner, agentId: AGENT, conversationId: CONVO });
    const refused = await run?.tools[0].invoke({ pullRequest: 'example-org/widgets#42' });
    expect(JSON.parse(String(refused))).toEqual({ status: 'refused', reason: 'not_accessible' });
    expect(usable).toHaveBeenCalledWith(connection, { id: OWNER, role: 'USER' });
    expect(await watches.list(OWNER, CONVO)).toEqual([]);
    usable.mockResolvedValue(true);
    const watching = await run?.tools[0].invoke({ pullRequest: 'example-org/widgets#42' });
    expect(JSON.parse(String(watching))).toMatchObject({ status: 'watching' });
  });

  describe('for a run in another process', () => {
    const connection = { id: 'conn_1', status: 'active', installation: '4400' };
    const web = (overrides: Record<string, unknown> = {}) =>
      host({
        connections: { get: jest.fn(async () => connection) },
        providers: {
          refer: async (input: string) => refer(app({ 'example-org/widgets': found() }))(input),
        },
        ...overrides,
      });
    const item = 'https://github.com/example-org/widgets/pull/42';

    it('follows what the web process finds, without asking a provider itself', async () => {
      const providers = { refer: jest.fn() };
      const { resolve } = host({ providers });
      const { locate } = web().resolve;
      const find = jest.fn((question: LocateQuestion) => locate({ id: OWNER }, question));
      const secrets = { ...createRunSecrets(jest.fn()), find };
      const run = await withRunTicket(
        'ticket',
        () => resolve({ user, agentId: AGENT, conversationId: CONVO }),
        { secrets },
      );
      const [watch, unwatch] = run?.tools ?? [];
      const watching = JSON.parse(String(await watch.invoke({ pullRequest: item })));
      expect(watching).toMatchObject({ status: 'watching', renewed: false });
      expect(await watches.list(OWNER, CONVO)).toMatchObject([
        { subscription: 'sub_1', connection: 'conn_1', label: 'Example-Org/Widgets#42' },
      ]);
      const stopped = JSON.parse(String(await unwatch.invoke({ pullRequest: item })));
      expect(stopped).toEqual({ status: 'stopped', pullRequest: 'Example-Org/Widgets#42' });
      expect(find.mock.calls).toEqual([[{ item, agentId: AGENT }], [{ item }]]);
      expect(providers.refer).not.toHaveBeenCalled();
    });

    it.each([
      ['does not allow following', { watch: false }],
      ['is off', { enabled: false }],
      ["is another tenant's", { tenantId: 'tenant-b' }],
      ["is another agent's", { agentId: 'agent_other' }],
    ])('finds nothing through a subscription that %s', async (_name, overrides) => {
      const get = jest.fn(async () => connection);
      const { resolve } = web({
        subscriptions: { list: async () => [subscription(overrides)] },
        connections: { get },
      });
      const located = await resolve.locate({ id: OWNER }, { item, agentId: AGENT });
      expect(located).toEqual({ ok: false, reason: 'not_accessible' });
      expect(get).not.toHaveBeenCalled();
    });

    it('finds nothing through a connection the person may not use, or with events off', async () => {
      const question = { item, agentId: AGENT };
      const refused = { ok: false, reason: 'not_accessible' };
      const unusable = web({ usable: async () => false }).resolve;
      await expect(unusable.locate({ id: OWNER }, question)).resolves.toEqual(refused);
      const off = web({ getAppConfig: async () => ({}) }).resolve;
      await expect(off.locate({ id: OWNER }, question)).resolves.toEqual(refused);
    });
  });

  it("offers nothing when the only subscriptions are another tenant's or do not allow it", async () => {
    const list = jest.fn(async () => [
      subscription({ watch: false }),
      subscription({ id: 'sub_t', tenantId: 'tenant-b' }),
    ]);
    const { resolve } = host({ subscriptions: { list } });
    expect(await resolve({ user, agentId: AGENT, conversationId: CONVO })).toBeUndefined();
  });
});

describe('createWatchContinueResolver', () => {
  const NO_PARENT = '00000000-0000-0000-0000-000000000000';
  const envelope = (
    watch: Pick<Watch, 'id'>,
    overrides: Partial<AgentContinueTriggerEnvelope['target']> = {},
  ) =>
    ({
      mode: 'continue',
      principal: { userId: OWNER },
      target: { agentId: AGENT, conversationId: CONVO, parentMessageId: NO_PARENT, ...overrides },
      event: {
        id: 'e',
        type: 'github.pull_request_review.submitted',
        occurredAt: 0,
        source: { type: SUBSCRIPTION_SOURCE, id: 'sub_1' },
        payload: { watch: watch.id },
      },
      input: 'Read it.',
    }) as unknown as AgentContinueTriggerEnvelope;
  const context = {} as AgentTriggerDispatchContext;

  async function stored() {
    const added = await watches.add(
      OWNER,
      {
        conversationId: CONVO,
        agentId: AGENT,
        subscription: 'sub_1',
        connection: 'conn_1',
        item: 'github:pr:700100#42',
        label: 'example-org/widgets#42',
      },
      { max: 5, ttlMs: 60_000 },
    );
    if (!added.ok) throw new Error('watch was not added');
    return added.value;
  }

  const resolver = (overrides: Record<string, unknown> = {}) =>
    createWatchContinueResolver({
      watches,
      subscriptions: { get: jest.fn(async () => subscription()) },
      getMessages: jest.fn(async () => [{ messageId: 'reply_9' }]),
      getGenerationJob: jest.fn(async () => null),
      giveUp: jest.fn(async () => {}),
      ...overrides,
    });

  it("appends the turn below the conversation's latest reply when it runs", async () => {
    const watch = await stored();
    expect(await resolver()(envelope(watch), context)).toEqual({
      status: 'ready',
      input: 'Read it.',
      parentMessageId: 'reply_9',
    });
  });

  it.each([
    ['legacy after an edit', undefined],
    ['stale', 0],
    ['malformed', '1'],
  ])('refuses a %s revision before checking conversation readiness', async (_label, revision) => {
    const watch = await stored();
    const getGenerationJob = jest.fn();
    const queued = envelope(watch);
    queued.event.payload = {
      watch: watch.id,
      ...(revision !== undefined && { subscriptionRevision: revision }),
    };
    await expect(
      resolver({
        subscriptions: { get: async () => subscription({ revision: 1 }) },
        getGenerationJob,
      })(queued, context),
    ).rejects.toMatchObject({ code: 'WATCH_STALE', retryable: false });
    expect(getGenerationJob).not.toHaveBeenCalled();
  });

  describe('of the subscribe tool', () => {
    const made = async (overrides: Partial<Parameters<Watches['add']>[1]> = {}) => {
      const added = await watches.add(
        OWNER,
        {
          conversationId: CONVO,
          agentId: AGENT,
          subscription: 'sub_1',
          connection: 'conn_1',
          item: 'github:pr:700100#42',
          label: 'example-org/widgets#42',
          madeBy: 'agent',
          ...overrides,
        },
        { max: 5, ttlMs: 60_000 },
      );
      if (!added.ok) throw new Error('watch was not added');
      return added.value;
    };
    const held = async () => (await watches.list(OWNER, CONVO))[0].held;

    it('asks about the person each time, and gives the agent its own instructions', async () => {
      const watch = await made({ instructions: 'Fix what the review asks for.' });
      const allowed = jest.fn(async () => ({ ok: true }) as const);
      expect(await resolver({ people: { allowed } })(envelope(watch), context)).toEqual({
        status: 'ready',
        input: 'Fix what the review asks for.',
        parentMessageId: 'reply_9',
      });
      expect(allowed).toHaveBeenCalledWith(OWNER, 'github:pr:700100#42');
    });

    it.each([
      ['hidden', 'access_lost', 'WATCH_ACCESS_LOST'],
      ['unlinked', 'account_unlinked', 'WATCH_ACCOUNT_UNLINKED'],
      ['unset', 'account_unset', 'WATCH_ACCOUNT_UNSET'],
    ] as const)('drops the event and says why when the item is %s', async (code, reason, put) => {
      const watch = await made();
      const getMessages = jest.fn(async () => [{ messageId: 'reply_9' }]);
      const giveUp = jest.fn(async () => {});
      const no = { allowed: async () => ({ ok: false, code }) as const };
      const resolve = resolver({ people: no, getMessages, giveUp });
      const sent = envelope(watch);
      expect(await resolve(sent, context)).toEqual({ status: 'settled' });
      expect(giveUp).toHaveBeenCalledWith(sent, { code: put, status: 403 });
      expect(getMessages).not.toHaveBeenCalled();
      expect(await held()).toBe(reason);
      const yes = { allowed: async () => ({ ok: true }) as const };
      expect(await resolver({ people: yes })(envelope(watch), context)).toMatchObject({
        status: 'ready',
      });
      expect(await held()).toBeUndefined();
    });

    it('retries while the person cannot be asked about, and never lets the event through', async () => {
      const watch = await made();
      const people = { allowed: async () => ({ ok: false, code: 'unavailable' }) as const };
      await expect(resolver({ people })(envelope(watch), context)).rejects.toMatchObject({
        code: 'WATCH_UNAVAILABLE',
        retryable: true,
      });
      expect(await held()).toBeUndefined();
    });

    it.each([
      ['asking about the person fails', { allowed: jest.fn().mockRejectedValue(new Error('db')) }],
      ['a no cannot be kept', { allowed: async () => ({ ok: false, code: 'hidden' }) as const }],
    ])('retries when %s', async (_label, people) => {
      const watch = await made();
      const hold = jest.fn().mockRejectedValue(new Error('db'));
      const getMessages = jest.fn();
      const failing = resolver({ people, getMessages, watches: { ...watches, hold } });
      await expect(failing(envelope(watch), context)).rejects.toMatchObject({
        code: 'WATCH_UNAVAILABLE',
        retryable: true,
      });
      expect(getMessages).not.toHaveBeenCalled();
    });

    it('lets an allowed event through when the pause it ends cannot be cleared', async () => {
      const watch = await made();
      await watches.hold(watch.id, OWNER, 'access_lost');
      const hold = jest.fn().mockRejectedValue(new Error('db'));
      const people = { allowed: async () => ({ ok: true }) as const };
      const resolve = resolver({ people, watches: { ...watches, hold } });
      expect(await resolve(envelope(watch), context)).toMatchObject({ status: 'ready' });
      expect(hold).toHaveBeenCalledWith(watch.id, OWNER, null);
    });

    it('retries an event it cannot put on record, rather than leave it waiting', async () => {
      const watch = await made();
      const people = { allowed: async () => ({ ok: false, code: 'hidden' }) as const };
      const giveUp = jest.fn().mockRejectedValue(new Error('db'));
      await expect(resolver({ people, giveUp })(envelope(watch), context)).rejects.toMatchObject({
        code: 'WATCH_UNAVAILABLE',
        retryable: true,
      });
    });

    it('lets nothing through where nobody can be asked', async () => {
      const watch = await made();
      expect(await resolver()(envelope(watch), context)).toEqual({ status: 'settled' });
      expect(await held()).toBe('account_unset');
    });

    it('asks about nobody for a watch made any other way', async () => {
      const allowed = jest.fn();
      const watch = await stored();
      await resolver({ people: { allowed } })(envelope(watch), context);
      expect(allowed).not.toHaveBeenCalled();
    });
  });

  it('leaves other sources to their own adapters', async () => {
    const watch = await stored();
    const other = envelope(watch);
    (other.event.source as { type: string }).type = 'remote_api_key';
    expect(await resolver()(other, context)).toBeUndefined();
  });

  it('refuses for good once the watch is stopped, or names another conversation', async () => {
    const watch = await stored();
    await expect(
      resolver()(envelope(watch, { conversationId: 'convo_other' }), context),
    ).rejects.toMatchObject({
      code: 'WATCH_GONE',
      retryable: false,
    });
    await watches.remove(watch.id, OWNER);
    await expect(resolver()(envelope(watch), context)).rejects.toMatchObject({
      code: 'WATCH_GONE',
      retryable: false,
    });
  });

  it.each([
    ['watching is turned off', { watch: false }],
    ['the subscription is turned off', { enabled: false }],
    ['the subscription is for another agent', { agentId: 'agent_other' }],
  ])('refuses for good a turn queued before %s', async (_label, edit) => {
    const watch = await stored();
    const get = jest.fn(async () => subscription(edit));
    await expect(
      resolver({ subscriptions: { get } })(envelope(watch), context),
    ).rejects.toMatchObject({ code: 'WATCH_NOT_ALLOWED', retryable: false });
    expect(get).toHaveBeenCalledWith('sub_1', OWNER);
  });

  it('retries a turn whose subscription cannot be read yet', async () => {
    const watch = await stored();
    const get = jest.fn(async () => {
      throw new Error('connection reset');
    });
    await expect(
      resolver({ subscriptions: { get } })(envelope(watch), context),
    ).rejects.toMatchObject({ code: 'WATCH_UNAVAILABLE', retryable: true });
  });

  it("refuses for good a watch of another owner's", async () => {
    const watch = await stored();
    const theirs = envelope(watch);
    (theirs.principal as { userId: string }).userId = OTHER;
    await expect(resolver()(theirs, context)).rejects.toMatchObject({ code: 'WATCH_GONE' });
  });

  it('waits without spending an attempt while the conversation is still answering', async () => {
    const watch = await stored();
    await expect(
      resolver({ getGenerationJob: async () => ({ status: 'running' }) })(envelope(watch), context),
    ).rejects.toMatchObject({
      code: 'WATCH_CONVERSATION_BUSY',
      retryable: true,
      deferWithoutAttempt: true,
    });
  });

  it('waits without spending an attempt while the last reply is still being written', async () => {
    const watch = await stored();
    // The first turn has claimed its terminal status, but its reply is not in the history yet.
    const getMessages = jest.fn(async () => []);
    await expect(
      resolver({
        getMessages,
        getGenerationJob: async () => ({
          status: 'completed',
          metadata: { terminalPersistencePending: true },
        }),
      })(envelope(watch), context),
    ).rejects.toMatchObject({
      code: 'WATCH_CONVERSATION_BUSY',
      retryable: true,
      deferWithoutAttempt: true,
    });
    expect(getMessages).not.toHaveBeenCalled();
  });

  it('refuses for good when the conversation has no reply to continue, as after its deletion', async () => {
    const watch = await stored();
    await expect(
      resolver({ getMessages: async () => [] })(envelope(watch), context),
    ).rejects.toMatchObject({ code: 'WATCH_GONE', retryable: false });
  });

  it('retries when history cannot be read', async () => {
    const watch = await stored();
    await expect(
      resolver({
        getMessages: async () => {
          throw new Error('down');
        },
      })(envelope(watch), context),
    ).rejects.toMatchObject({ code: 'WATCH_UNAVAILABLE', retryable: true });
  });

  describe("a group's conversation, which its subscription's first event starts", () => {
    const grouped = { get: jest.fn(async () => subscription({ group: { by: 'item' } })) };

    async function claimed() {
      const claim = await watches.claim(
        {
          user: OWNER,
          conversationId: CONVO,
          agentId: AGENT,
          subscription: 'sub_1',
          connection: 'conn_1',
          item: 'github:pr:700100#42',
          label: 'example-org/widgets#42',
          origin: 'github_first',
        },
        60_000,
      );
      return claim.value;
    }

    it('continues it under the grouping, whether or not the agent may follow from a chat', async () => {
      const watch = await claimed();
      const get = jest.fn(async () => subscription({ group: { by: 'item' }, watch: false }));
      expect(await resolver({ subscriptions: { get } })(envelope(watch), context)).toMatchObject({
        status: 'ready',
        parentMessageId: 'reply_9',
      });
    });

    it('holds it to the ordinary rule once the subscription no longer groups its runs', async () => {
      const watch = await claimed();
      const off = jest.fn(async () => subscription({ watch: false }));
      await expect(
        resolver({ subscriptions: { get: off } })(envelope(watch), context),
      ).rejects.toMatchObject({ code: 'WATCH_NOT_ALLOWED', retryable: false });
      // Where the agent may follow from a chat, the chat goes on following the item.
      const on = jest.fn(async () => subscription({ watch: true }));
      expect(
        await resolver({ subscriptions: { get: on } })(envelope(watch), context),
      ).toMatchObject({ status: 'ready' });
    });

    it('waits without spending an attempt while the turn that starts it has not answered', async () => {
      const watch = await claimed();
      await expect(
        resolver({ subscriptions: grouped, getMessages: async () => [] })(envelope(watch), context),
      ).rejects.toMatchObject({
        code: 'WATCH_CONVERSATION_PENDING',
        retryable: true,
        deferWithoutAttempt: true,
      });
      expect(await watches.get(watch.id, OWNER)).not.toBeNull();
    });

    it('waits as long as the start itself waits for a free place', async () => {
      const watch = await claimed();
      const later = () => Date.parse(watch.createdAt) + 5 * CLAIM_PENDING_MS;
      const getLast = async () => ({ status: 'pending' as const });
      await expect(
        resolver({ subscriptions: grouped, getMessages: async () => [], now: later, getLast })(
          envelope(watch),
          context,
        ),
      ).rejects.toMatchObject({ code: 'WATCH_CONVERSATION_PENDING', deferWithoutAttempt: true });
      expect(await watches.get(watch.id, OWNER)).not.toBeNull();
    });

    it('goes by the latest start of the run it comes after, and looks less often while that waits', async () => {
      const watch = await claimed();
      const startBy = new Date();
      const getLast = async () => ({ status: 'pending' as const, startBy, parked: true as const });
      await expect(
        resolver({ subscriptions: grouped, getMessages: async () => [], getLast })(
          envelope(watch),
          context,
        ),
      ).rejects.toMatchObject({ code: 'WATCH_CONVERSATION_PENDING', startBy, retryAfter: '30' });
    });

    it('is given up as soon as its start is, though the source of that is still to be told', async () => {
      const watch = await claimed();
      const lastError = { code: 'START_NO_CAPACITY', retryable: false } as never;
      const getLast = async () => ({ status: 'pending' as const, lastError });
      await expect(
        resolver({ subscriptions: grouped, getMessages: async () => [], getLast })(
          envelope(watch),
          context,
        ),
      ).rejects.toMatchObject({ code: 'START_EXPIRED' });
    });

    it('is given up with its start, every turn queued behind it alike', async () => {
      const watch = await claimed();
      const settledAt = new Date();
      const getLast = async () => ({
        status: 'dead' as const,
        settledAt,
        lastError: { code: 'START_NO_CAPACITY' },
      });
      const next = resolver({ subscriptions: grouped, getMessages: async () => [], getLast });
      for (let turn = 0; turn < 2; turn += 1) {
        await expect(next(envelope(watch), context)).rejects.toMatchObject({
          code: 'START_EXPIRED',
          retryable: false,
        });
      }
      expect(await watches.get(watch.id, OWNER)).toBeNull();
    });

    it('gives the claim up once that turn ended without starting it, so the next event starts one', async () => {
      const watch = await claimed();
      const later = () => Date.parse(watch.createdAt) + CLAIM_PENDING_MS;
      await expect(
        resolver({ subscriptions: grouped, getMessages: async () => [], now: later })(
          envelope(watch),
          context,
        ),
      ).rejects.toMatchObject({ code: 'WATCH_GONE', retryable: false });
      expect(await watches.get(watch.id, OWNER)).toBeNull();
    });
  });
});

describe('createWatchHandlers', () => {
  function response() {
    const res = { statusCode: 200, body: undefined as unknown, ended: false };
    const api = {
      status: (code: number) => {
        res.statusCode = code;
        return api;
      },
      json: (body: unknown) => {
        res.body = body;
        return api;
      },
      end: () => {
        res.ended = true;
        return api;
      },
    };
    return { res, api };
  }
  const request = (overrides: Record<string, unknown>) =>
    ({ user: { id: OWNER }, query: {}, params: {}, ...overrides }) as unknown as ServerRequest;

  async function stored(owner = OWNER) {
    const added = await watches.add(
      owner,
      {
        conversationId: CONVO,
        agentId: AGENT,
        subscription: 'sub_1',
        connection: 'conn_1',
        item: 'github:pr:700100#42',
        label: 'example-org/widgets#42',
      },
      { max: 5, ttlMs: 60_000 },
    );
    if (!added.ok) throw new Error('watch was not added');
    return added.value;
  }

  const live = { get: jest.fn(async () => subscription()) };

  it.each([
    ['live', {}, undefined],
    ['subscription_off', { enabled: false }, 'subscription_off'],
    ['watching_off', { watch: false }, 'watching_off'],
    ['unbound', { agentId: 'agent_other' }, 'unbound'],
  ])('lists a watch as %s from its subscription as it stands', async (_label, edit, paused) => {
    await stored();
    const get = jest.fn(async () => subscription(edit));
    const handlers = createWatchHandlers({ watches, subscriptions: { get } });
    const ok = response();
    await handlers.list(request({ query: { conversationId: CONVO } }), ok.api as never);
    const [listed] = (ok.res.body as { watches: ListedWatch[] }).watches;
    expect(listed.paused).toBe(paused);
    expect(get).toHaveBeenCalledWith('sub_1', OWNER);
  });

  it('lists a watch whose subscription is gone as unbound, reading each subscription once', async () => {
    await stored();
    await watches.add(
      OWNER,
      {
        conversationId: CONVO,
        agentId: AGENT,
        subscription: 'sub_1',
        connection: 'conn_1',
        item: 'github:pr:700100#43',
        label: 'example-org/widgets#43',
      },
      { max: 5, ttlMs: 60_000 },
    );
    const get = jest.fn(async () => null);
    const handlers = createWatchHandlers({ watches, subscriptions: { get } });
    const ok = response();
    await handlers.list(request({ query: { conversationId: CONVO } }), ok.api as never);
    const listed = (ok.res.body as { watches: ListedWatch[] }).watches;
    expect(listed.map((watch) => watch.paused)).toEqual(['unbound', 'unbound']);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('lets the turns of a followed item use tools again, for its own person alone', async () => {
    const { id, expiresAt: _end, createdAt: _made, ...watch } = await stored();
    await watches.add(
      OWNER,
      { ...watch, madeBy: 'agent', tools: false },
      { max: 5, ttlMs: 60_000 },
    );
    expect(await watches.get(id, OWNER)).toMatchObject({ tools: false });
    const handlers = createWatchHandlers({ watches, subscriptions: live });
    const other = response();
    await handlers.allow(request({ user: { id: OTHER }, params: { id } }), other.api as never);
    expect(other.res).toMatchObject({ statusCode: 404, body: { code: 'watch_not_found' } });
    const ok = response();
    await handlers.allow(request({ params: { id } }), ok.api as never);
    expect(ok.res).toMatchObject({ statusCode: 200, body: { id } });
    expect(await watches.get(id, OWNER)).not.toHaveProperty('tools');
  });

  it("lists the caller's watches on a conversation and refuses a missing conversation id", async () => {
    await stored();
    await stored(OTHER);
    const handlers = createWatchHandlers({ watches, subscriptions: live });
    const ok = response();
    await handlers.list(request({ query: { conversationId: CONVO } }), ok.api as never);
    expect((ok.res.body as { watches: Watch[] }).watches.map((watch) => watch.user)).toEqual([
      OWNER,
    ]);
    const bad = response();
    await handlers.list(request({ query: {} }), bad.api as never);
    expect(bad.res).toMatchObject({ statusCode: 400, body: { code: 'watch_invalid' } });
  });

  it("lists what one trigger's owner follows under it, and why it waits", async () => {
    const watch = await stored();
    await stored(OTHER);
    const handlers = createWatchHandlers({
      subscriptions: live,
      watches: {
        ...watches,
        under: async (...args) =>
          (await watches.under(...args)).map((entry) => ({ ...entry, held: 'access_lost' })),
      },
    });
    const list = async (subscriptionId: string) => {
      const ok = response();
      await handlers.list(request({ query: { subscription: subscriptionId } }), ok.api as never);
      return (ok.res.body as { watches: ListedWatch[] }).watches;
    };
    expect(await list('sub_1')).toMatchObject([{ id: watch.id, paused: 'access_lost' }]);
    expect(await list('sub_2')).toEqual([]);
  });

  it("removes the caller's watch and answers another's as not found", async () => {
    const theirs = await stored(OTHER);
    const mine = await stored();
    const handlers = createWatchHandlers({ watches, subscriptions: live });
    const refused = response();
    await handlers.remove(request({ params: { id: theirs.id } }), refused.api as never);
    expect(refused.res).toMatchObject({ statusCode: 404, body: { code: 'watch_not_found' } });
    const removed = response();
    await handlers.remove(request({ params: { id: mine.id } }), removed.api as never);
    expect(removed.res).toMatchObject({ statusCode: 204, ended: true });
    expect(await watches.list(OTHER, CONVO)).toHaveLength(1);
  });

  it('answers a store failure with a stable code and no error text', async () => {
    const handlers = createWatchHandlers({
      subscriptions: live,
      watches: {
        ...watches,
        list: async () => {
          throw new Error('SECRET-DETAIL');
        },
      },
    });
    const failed = response();
    await handlers.list(request({ query: { conversationId: CONVO } }), failed.api as never);
    expect(failed.res).toMatchObject({ statusCode: 500, body: { code: 'watch_unavailable' } });
    expect(JSON.stringify(failed.res.body)).not.toContain('SECRET-DETAIL');
  });
});
