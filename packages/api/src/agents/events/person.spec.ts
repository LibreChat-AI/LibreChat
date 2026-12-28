import { generateKeyPairSync } from 'node:crypto';
import type { AppConfig } from '@librechat/data-schemas';
import type { PullRequestUserToken } from '~/pulls/handler';
import type { PullRequestFetch } from '~/pulls/shared';
import type { EventConfig } from './settings';
import { createGitHubAccounts, createPeople } from './person';
import { createProviders } from './providers';
import { eventSettings } from './settings';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const KEY = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs1', format: 'pem' })
  .toString();
const env = { APP_ID: '123456', APP_KEY: KEY, APP_SECRET: 's', OAUTH_ID: 'id', OAUTH_KEY: 'key' };
const PERSON = { id: 'user_1', role: 'USER' };
const PULL = 'github:pr:7001#42';

type Page = { status: number; body?: object; headers?: Record<string, string> };

const page = (kind: 'pull' | 'issues', name = 'Example-Org/Widgets', number = 42): Page => ({
  status: 200,
  body: {
    html_url: `https://github.com/${name}/${kind}/${number}`,
  },
});

function setup(
  answers: Record<string, Page | Error> = {},
  options: {
    token?: PullRequestUserToken;
    watch?: EventConfig['watch'];
    events?: Partial<EventConfig> | null;
    pulls?: object;
  } = {},
) {
  let clock = 0;
  const calls: Array<{ url: string; auth?: string }> = [];
  const fetch: PullRequestFetch = async (url, init) => {
    calls.push({ url, auth: new Headers(init?.headers).get('authorization') ?? undefined });
    const answer = answers[url.replace('https://api.github.com', '')] ?? { status: 404, body: {} };
    if (answer instanceof Error) throw answer;
    return Response.json(answer.body ?? {}, { status: answer.status, headers: answer.headers });
  };
  const events = {
    enabled: true,
    github: {
      appId: '${APP_ID}',
      privateKey: '${APP_KEY}',
      webhookSecret: '${APP_SECRET}',
    },
    watch: options.watch,
    ...options.events,
  };
  const pullRequests = {
    oauth: { clientId: '${OAUTH_ID}', clientSecret: '${OAUTH_KEY}' },
    ...options.pulls,
  };
  const config = { endpoints: { agents: { events, pullRequests } } } as unknown as AppConfig;
  const getAppConfig = jest.fn(async () => config);
  const token =
    options.token ??
    Object.assign(async (userId: string) => (userId ? 'gho_person' : null), {
      reject: jest.fn(),
    });
  const accounts = createGitHubAccounts({ getAppConfig, env, token });
  const people = createPeople({
    getAppConfig,
    env,
    providers: createProviders({ fetch }),
    accounts: { github: accounts },
    // As the database returns it: a stored user has no `id` of its own.
    person: async (id) => (id === 'gone' ? null : { role: PERSON.role }),
    now: () => clock,
  });
  return {
    people,
    calls,
    accounts,
    settings: eventSettings(events, env),
    pass: (ms: number) => {
      clock += ms;
    },
  };
}

const see = ({ people }: ReturnType<typeof setup>, reference = 'example-org/widgets#42') =>
  people.see(PERSON, 'github', { reference });

describe('what a person sees', () => {
  it('asks with their own token, and takes the name and the kind from the answer', async () => {
    const run = setup({
      '/repos/example-org/widgets/issues/42': page('pull'),
      '/repos/old/name/issues/7': page('issues', 'example-org/moved', 9),
    });
    expect(await see(run)).toEqual({
      ok: true,
      value: {
        kind: 'pr',
        reference: 'Example-Org/Widgets#42',
      },
    });
    expect(await see(run, 'https://github.com/old/name/issues/7')).toMatchObject({
      value: { kind: 'issue', reference: 'example-org/moved#9' },
    });
    expect(new Set(run.calls.map(({ auth }) => auth))).toEqual(new Set(['Bearer gho_person']));
  });

  it('asks where the deployment has token connections and no app', async () => {
    const connections: EventConfig['connections'] = { kinds: ['github_token'] };
    const run = setup(
      {
        '/repos/example-org/widgets/issues/42': page('pull'),
        '/repositories/7001/issues/42': page('pull'),
      },
      { events: { connections, github: undefined } },
    );
    expect(run.settings?.github?.app).toBeUndefined();
    expect((await see(run)).ok).toBe(true);
    expect(await run.people.allowed(PERSON.id, PULL)).toEqual({ ok: true });
  });

  it.each([
    ['not found', { status: 404 }],
    ['deleted', { status: 410 }],
    ['refused, as by an organization that asks for its own sign-in', { status: 403 }],
    [
      'a page on another host',
      { status: 200, body: { html_url: 'https://x.test/a/b/pull/1', title: 't' } },
    ],
  ])('says the same for one that is %s', async (_name, answer) => {
    const run = setup({ '/repos/example-org/widgets/issues/42': answer });
    expect(await see(run)).toEqual({ ok: false, error: { code: 'hidden' } });
  });

  it.each([
    ['is down', { status: 502 }],
    ['cannot be reached', new Error('socket')],
    ['limits the person', { status: 429, headers: { 'retry-after': '30' } }],
    ['answers with something else', { status: 200, body: { title: 1 } }],
  ])('is unavailable while GitHub %s', async (_name, answer) => {
    const run = setup({ '/repos/example-org/widgets/issues/42': answer });
    expect(await see(run)).toEqual({ ok: false, error: { code: 'unavailable' } });
  });

  it('refreshes a token GitHub refused once, then says the account is not connected', async () => {
    const answers: Record<string, Page> = {
      '/repos/example-org/widgets/issues/42': { status: 401 },
    };
    const reject = jest.fn(async () => {
      answers['/repos/example-org/widgets/issues/42'] = page('pull');
    });
    const token = Object.assign(async () => 'gho_old', { reject });
    expect(await see(setup(answers, { token }))).toMatchObject({ ok: true });
    expect(reject).toHaveBeenCalledWith('user_1', expect.anything(), 'gho_old');

    const refused = setup({ '/repos/example-org/widgets/issues/42': { status: 401 } });
    expect(await see(refused)).toEqual({ ok: false, error: { code: 'unlinked' } });
    expect(refused.calls).toHaveLength(2);
  });

  it('tells a person without an account from a server that offers none', async () => {
    const without = setup({}, { token: async () => null });
    expect(await see(without)).toEqual({ ok: false, error: { code: 'unlinked' } });
    const unset = { ok: false, error: { code: 'unset' } };
    expect(await see(setup({}, { pulls: { oauth: undefined } }))).toEqual(unset);
    expect(await see(setup({}, { pulls: { enabled: false } }))).toEqual(unset);
    expect(await see(setup({}, { events: { enabled: false } }))).toEqual(unset);
  });

  it('sends no token to a host people do not sign in to', async () => {
    const run = setup({}, { pulls: { host: 'git.example.com' } });
    expect(await see(run)).toEqual({ ok: false, error: { code: 'unset' } });
    expect(run.calls).toEqual([]);
  });

  it('is unavailable when the account cannot be read', async () => {
    const token = async () => {
      throw new Error('store down');
    };
    expect(await see(setup({}, { token }))).toEqual({ ok: false, error: { code: 'unavailable' } });
  });
});

describe('whether a person may still see an item', () => {
  const path = '/repositories/7001/issues/42';

  it('asks by the repository’s own id and reuses a yes for a minute', async () => {
    const run = setup({ [path]: page('pull') });
    const [first, second] = await Promise.all([
      run.people.allowed(PERSON.id, PULL),
      run.people.allowed(PERSON.id, PULL),
    ]);
    expect([first, second]).toEqual([{ ok: true }, { ok: true }]);
    run.pass(59_999);
    await run.people.allowed(PERSON.id, PULL);
    expect(run.calls).toHaveLength(1);
    run.pass(1);
    await run.people.allowed(PERSON.id, PULL);
    expect(run.calls).toHaveLength(2);
    await run.people.allowed('user_2', PULL);
    expect(run.calls).toHaveLength(3);
  });

  it('asks every time when the operator sets 0', async () => {
    const run = setup({ [path]: page('pull') }, { watch: { accessTtlSeconds: 0 } });
    await run.people.allowed(PERSON.id, PULL);
    await run.people.allowed(PERSON.id, PULL);
    expect(run.calls).toHaveLength(2);
  });

  it('never reuses a no', async () => {
    const answers: Record<string, Page> = { [path]: { status: 404 } };
    const run = setup(answers);
    expect(await run.people.allowed(PERSON.id, PULL)).toEqual({ ok: false, code: 'hidden' });
    answers[path] = page('pull');
    expect(await run.people.allowed(PERSON.id, PULL)).toEqual({ ok: true });
  });

  it('refuses for a person who is gone', async () => {
    const run = setup({ [path]: page('pull') });
    expect(await run.people.allowed('gone', PULL)).toEqual({ ok: false, code: 'unlinked' });
    expect(run.calls).toEqual([]);
  });

  it('refuses an item of no known provider, or one nobody can be asked about as', async () => {
    const { people } = setup();
    expect(await people.allowed(PERSON.id, 'other:pr:1')).toEqual({ ok: false, code: 'unset' });
    expect(await people.allowed(PERSON.id, 'linear:issue:1')).toEqual({ ok: false, code: 'unset' });
  });
});
