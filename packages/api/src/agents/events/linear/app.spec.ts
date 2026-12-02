import { logger } from '@librechat/data-schemas';
import { stripVTControlCharacters } from 'node:util';
import type { AppConfig, Reply } from './app';
import { linearCallback, linearSetup } from './setup';
import { createLinearApp, LinearError } from './app';

/**
 * Linear as the client sees it, played by a `fetch` built here. Its replies follow Linear's
 * developer pages (OAuth 2.0, rate limiting, agent interaction) and the error `type` strings
 * Linear's own SDK reads; none was captured from a real request.
 */

const NOW = 1_796_040_000_000;
const WORKSPACE = 'dc844923-f9a4-40a3-825c-dea7747e57d6';
const OTHER = '11111111-2222-4333-8444-555555555555';
const APP_USER = '6f0f2f0a-3c1d-4f0e-8a55-0d9a4d1b7c22';
const MEMBER = 'b5ea5f1f-8adc-4f52-b4bd-ab4e84cf51ba';
const SESSION = '8c2f7d7e-1a4b-4d6f-9c33-5e1b0a7f4d90';
const ISSUE = '539068e2-ae88-4d09-bd75-22eb4a59612f';
const ACTIVITY = 'e3a1b2c4-5d6f-4a7b-8c9d-0e1f2a3b4c5d';
const ACCESS = 'access-token-00a21d8b0c4e2375114e49c067dfb81e';
const REFRESH = 'refresh-token-sz0c8ffy95zj2ff6bh1hiausauw3dbfs';
const SECRET = 'client-secret-9f1c2d3e4b5a6978';

const CONFIG: AppConfig = {
  id: 'client-id-2b6b0c7e',
  secret: SECRET,
  redirect: 'https://chat.example.com/events/connect',
  timeoutMs: 1000,
};

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  form?: Record<string, string>;
  operation?: string;
  variables?: Record<string, unknown>;
}

type Answer = { status?: number; body?: unknown; headers?: Record<string, string>; text?: string };

function json(answer: Answer): Response {
  const text = answer.text ?? JSON.stringify(answer.body ?? {});
  return new Response(text, {
    status: answer.status ?? 200,
    headers: { 'content-type': 'application/json', ...answer.headers },
  });
}

/** A fake Linear: `answers` are served in order, the last one again once they run out. */
function linear(...answers: Array<Answer | Error>) {
  const calls: Call[] = [];
  const fetch = jest.fn(async (url: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = typeof init?.body === 'string' ? init.body : '';
    const call: Call = { url, method: init?.method ?? 'GET', headers };
    if (headers['Content-Type'] === 'application/x-www-form-urlencoded') {
      call.form = Object.fromEntries(new URLSearchParams(body));
    } else if (body) {
      const sent = JSON.parse(body) as { query: string; variables: Record<string, unknown> };
      call.operation = /^(?:query|mutation) (\w+)/.exec(sent.query)?.[1];
      call.variables = sent.variables;
    }
    calls.push(call);
    const answer = answers[Math.min(calls.length, answers.length) - 1];
    if (answer instanceof Error) {
      throw answer;
    }
    return json(answer);
  });
  return { fetch, calls };
}

function client(
  host: { fetch: (url: string, init?: RequestInit) => Promise<Response> },
  options: {
    tokens?: Record<string, string | null>;
    clock?: { at: number };
    config?: Partial<AppConfig>;
  } = {},
) {
  const held = options.tokens ?? { [WORKSPACE]: ACCESS, [OTHER]: ACCESS };
  const get = jest.fn(async (workspace: string) => held[workspace] ?? null);
  const app = createLinearApp(
    { ...CONFIG, ...options.config },
    { fetch: host.fetch, tokens: { get }, now: () => options.clock?.at ?? NOW },
  );
  return { app, get };
}

const tokens = (overrides: Record<string, unknown> = {}): Answer => ({
  body: {
    access_token: ACCESS,
    token_type: 'Bearer',
    expires_in: 86399,
    scope: 'read write app:assignable app:mentionable',
    refresh_token: REFRESH,
    ...overrides,
  },
});

const data = (value: Record<string, unknown>): Answer => ({ body: { data: value } });
const refused = (type: string, status = 200): Answer => ({
  status,
  body: {
    errors: [{ message: `Secret detail about ${ACCESS}`, extensions: { type, userError: true } }],
  },
});

const code = <T>(reply: Reply<T>) => (reply.ok ? 'ok' : reply.error.code);

async function thrown(run: () => Promise<unknown>): Promise<LinearError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof LinearError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected a LinearError');
}

describe('the install link', () => {
  it('asks Linear to install the application as itself, with the scopes an agent needs', () => {
    const { app } = client(linear());
    const url = new URL(app.authorize('signed.state-token_1'));
    expect(`${url.origin}${url.pathname}`).toBe('https://linear.app/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: CONFIG.id,
      redirect_uri: CONFIG.redirect,
      scope: 'read,write,app:assignable,app:mentionable',
      state: 'signed.state-token_1',
      actor: 'app',
      prompt: 'consent',
    });
    expect(url.href).not.toContain(SECRET);
  });

  it('throws for a state that is not a plain token', () => {
    const { app } = client(linear());
    for (const state of ['', 'two words', 'a&actor=user', 'x'.repeat(2049)]) {
      expect(() => app.authorize(state)).toThrow(RangeError);
    }
  });
});

describe('exchanging an authorization code', () => {
  it('posts the code as a form with the client’s credentials and returns the pair', async () => {
    const host = linear(tokens());
    const { app } = client(host);
    const reply = await app.redeem('9a5190f637d8b1ad0ca92ab3ec4c0d033ad6c862');
    expect(reply).toEqual({
      ok: true,
      value: {
        access: ACCESS,
        refresh: REFRESH,
        expiresAt: NOW + 86_399_000,
        scopes: ['read', 'write', 'app:assignable', 'app:mentionable'],
      },
    });
    expect(host.calls).toHaveLength(1);
    expect(host.calls[0]).toMatchObject({
      url: 'https://api.linear.app/oauth/token',
      method: 'POST',
      form: {
        grant_type: 'authorization_code',
        code: '9a5190f637d8b1ad0ca92ab3ec4c0d033ad6c862',
        redirect_uri: CONFIG.redirect,
        client_id: CONFIG.id,
        client_secret: SECRET,
      },
    });
    expect(host.calls[0].headers['User-Agent']).toBe('LibreChat-Agent-Events');
    expect(host.calls[0].headers.Authorization).toBeUndefined();
  });

  it('counts the token’s lifetime from when it was asked for, not from when the answer came', async () => {
    const clock = { at: NOW };
    const host = linear(tokens());
    const slow = {
      fetch: async (url: string, init?: RequestInit) => {
        clock.at = NOW + 5000;
        return host.fetch(url, init);
      },
    };
    const reply = await client(slow, { clock }).app.redeem('code1');
    expect(reply.ok && reply.value.expiresAt).toBe(NOW + 86_399_000);
  });

  it('reads scopes sent as a list or separated by commas', async () => {
    const listed = client(linear(tokens({ scope: ['read', 'write', 7, ''] })));
    const commas = client(linear(tokens({ scope: 'read,write' })));
    const none = client(linear(tokens({ scope: null })));
    const a = await listed.app.redeem('code1');
    const b = await commas.app.redeem('code1');
    const c = await none.app.redeem('code1');
    expect(a.ok && a.value.scopes).toEqual(['read', 'write']);
    expect(b.ok && b.value.scopes).toEqual(['read', 'write']);
    expect(c.ok && c.value.scopes).toEqual([]);
  });

  it('refuses a code that is not one without asking Linear', async () => {
    const host = linear(tokens());
    const { app } = client(host);
    for (const bad of ['', 'two words', 'a&grant_type=client_credentials', 'x'.repeat(513)]) {
      expect(code(await app.redeem(bad))).toBe('code');
    }
    expect(host.fetch).not.toHaveBeenCalled();
  });

  it('says so when Linear does not accept the code or the callback address', async () => {
    for (const error of ['invalid_grant', 'invalid_request', 'redirect_uri_mismatch']) {
      const { app } = client(linear({ status: 400, body: { error, error_description: SECRET } }));
      const reply = await app.redeem('code1');
      expect(reply).toEqual({ ok: false, error: { code: 'code' } });
    }
  });

  it('says the credential is wrong when Linear rejects the client', async () => {
    for (const answer of [
      { status: 400, body: { error: 'invalid_client' } },
      { status: 400, body: { error: 'unauthorized_client' } },
      { status: 401, body: {} },
      { status: 401, text: 'Unauthorized' },
    ]) {
      expect(code(await client(linear(answer)).app.redeem('code1'))).toBe('credential');
    }
  });

  it('passes on the wait when the token endpoint limits', async () => {
    const { app } = client(linear({ status: 429, headers: { 'retry-after': '30' } }));
    expect(await app.redeem('code1')).toEqual({
      ok: false,
      error: { code: 'limited', retryAfterMs: 30_000 },
    });
  });

  it('throws an outage for a server error, an unknown refusal, or a reply that does not read', async () => {
    const cases: Array<[Answer, number]> = [
      [{ status: 500, body: {} }, 500],
      [{ status: 400, body: { error: 'something_new' } }, 400],
      [{ status: 400, body: {} }, 400],
      [{ status: 200, text: '<html>' }, 200],
      [tokens({ refresh_token: undefined }), 200],
      [tokens({ access_token: 'has spaces' }), 200],
      [tokens({ access_token: 12345 }), 200],
      [{ status: 500, ...tokens() }, 500],
      [tokens({ refresh_token: 42 }), 200],
      [tokens({ expires_in: '86399' }), 200],
      [tokens({ expires_in: 0 }), 200],
      [{ status: 200, body: { error: 'Error', error_description: 'not enabled' } }, 200],
    ];
    for (const [answer, status] of cases) {
      const error = await thrown(() => client(linear(answer)).app.redeem('code1'));
      expect(error.code).toBe('upstream');
      expect(error.status).toBe(status);
    }
  });

  it('tells a request that did not complete from one that ran out of time', async () => {
    const down = await thrown(() =>
      client(linear(new Error(`ECONNRESET ${SECRET}`))).app.redeem('c1'),
    );
    expect(down.code).toBe('network');
    expect(down.message).toBe('Linear app request failed: network');
    expect(down.cause).toBeUndefined();

    const slow = {
      fetch: jest.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      ),
    };
    const late = await thrown(() => client(slow, { config: { timeoutMs: 5 } }).app.redeem('code1'));
    expect(late.code).toBe('timeout');
  });
});

describe('claiming a workspace', () => {
  function claim(...answers: Answer[]) {
    const host = linear(...answers);
    const { app } = client(host);
    const callback = linearCallback({ code: 'fixture-authorization-code' });
    if (callback == null) throw new Error('Invalid fixture callback');
    const transport = logger.transports.find((one) => one.constructor.name === 'Console');
    const format = transport?.format;
    if (transport == null || format == null) throw new Error('Missing console formatter');
    const lines: string[] = [];
    const transform = format.transform.bind(format);
    jest.replaceProperty(transport, 'silent', false);
    jest.spyOn(format, 'transform').mockImplementation((info, options) => {
      const output = transform(info, options);
      if (output && typeof output === 'object') {
        lines.push(stripVTControlCharacters(String(output[Symbol.for('message')])));
      }
      return false;
    });
    return { result: linearSetup(app, CONFIG.redirect!).claim(callback), lines, host };
  }

  it.each([
    [
      { status: 400, body: { error: 'invalid_grant', error_description: SECRET } },
      { code: 'code' },
    ],
    [
      { status: 401, body: { error: 'invalid_client', error_description: SECRET } },
      { code: 'credential' },
    ],
    [
      { status: 429, headers: { 'retry-after': '30' } },
      { code: 'limited', retryAfterMs: 30_000 },
    ],
  ])(
    'logs a classified exchange refusal without printing provider details',
    async (answer, error) => {
      const { result, lines } = claim(answer);
      expect(await result).toEqual({ ok: false, error });
      expect(lines).toEqual([
        expect.stringContaining(`Linear refused the authorization code exchange (${error.code})`),
      ]);
      expect(lines[0]).not.toContain(SECRET);
      expect(lines[0]).not.toContain('fixture-authorization-code');
    },
  );

  it('logs missing scopes without logging any part of the grant or looking up the workspace', async () => {
    const { result, lines, host } = claim(tokens({ scope: `read write app:assignable ${SECRET}` }));
    expect(await result).toEqual({ ok: false, error: { code: 'code' } });
    expect(lines).toEqual([expect.stringContaining('incomplete event scopes (missing_scopes)')]);
    expect(lines[0]).not.toContain(SECRET);
    expect(lines[0]).not.toContain(ACCESS);
    expect(lines[0]).not.toContain(REFRESH);
    expect(host.calls).toHaveLength(1);
  });

  it('accepts every required scope in any order without a warning', async () => {
    const { result, lines } = claim(
      tokens({ scope: 'app:mentionable,read,app:assignable,write' }),
      data({ viewer: { id: APP_USER, app: true, organization: { id: WORKSPACE, name: 'Team' } } }),
    );
    expect(await result).toMatchObject({ ok: true, value: { installation: WORKSPACE } });
    expect(lines).toHaveLength(0);
  });
});

describe('refreshing a token pair', () => {
  it('posts the refresh token and returns the replacement pair', async () => {
    const host = linear(tokens({ access_token: 'new-access-1', refresh_token: 'new-refresh-1' }));
    const reply = await client(host).app.refresh(REFRESH);
    expect(reply.ok && reply.value).toMatchObject({
      access: 'new-access-1',
      refresh: 'new-refresh-1',
    });
    expect(host.calls[0].form).toEqual({
      grant_type: 'refresh_token',
      refresh_token: REFRESH,
      client_id: CONFIG.id,
      client_secret: SECRET,
    });
  });

  it('says the authorization is gone when Linear does not accept the token', async () => {
    const host = linear({ status: 400, body: { error: 'invalid_grant' } });
    expect(await client(host).app.refresh(REFRESH)).toEqual({
      ok: false,
      error: { code: 'revoked' },
    });
  });

  it('refuses a token that is not one without asking Linear', async () => {
    const host = linear(tokens());
    expect(code(await client(host).app.refresh('not a token'))).toBe('revoked');
    expect(host.fetch).not.toHaveBeenCalled();
  });

  it('can be made again with the same token after an answer was lost', async () => {
    const host = linear(new Error('socket hang up'), tokens({ refresh_token: 'new-refresh-1' }));
    const { app } = client(host);
    expect((await thrown(() => app.refresh(REFRESH))).code).toBe('network');
    const again = await app.refresh(REFRESH);
    expect(again.ok && again.value.refresh).toBe('new-refresh-1');
    expect(host.calls.map((call) => call.form?.refresh_token)).toEqual([REFRESH, REFRESH]);
  });
});

describe('who the app is in a workspace', () => {
  const viewer = (overrides: Record<string, unknown> = {}) =>
    data({
      viewer: {
        id: APP_USER.toUpperCase(),
        app: true,
        organization: { id: WORKSPACE.toUpperCase(), name: 'Example Workspace' },
        ...overrides,
      },
    });

  it('reads the workspace and the app’s own user with the token it is given', async () => {
    const host = linear(viewer());
    const { app, get } = client(host);
    expect(await app.identify(ACCESS)).toEqual({
      ok: true,
      value: { workspace: WORKSPACE, name: 'Example Workspace', user: APP_USER },
    });
    expect(host.calls[0]).toMatchObject({
      url: 'https://api.linear.app/graphql',
      method: 'POST',
      operation: 'Identify',
    });
    expect(host.calls[0].headers.Authorization).toBe(`Bearer ${ACCESS}`);
    expect(get).not.toHaveBeenCalled();
  });

  it('refuses a user actor even when it identifies a workspace', async () => {
    const { app } = client(linear(viewer({ app: false })));
    expect(code(await app.identify(ACCESS))).toBe('forbidden');
  });

  it('keeps at most a hundred characters of a workspace’s name', async () => {
    const host = linear(viewer({ organization: { id: WORKSPACE, name: 'n'.repeat(300) } }));
    const reply = await client(host).app.identify(ACCESS);
    expect(reply.ok && reply.value.name).toHaveLength(100);
  });

  it('refuses a token that is not one, and passes on Linear rejecting a real one', async () => {
    const host = linear({ status: 401, body: {} });
    const { app } = client(host);
    expect(code(await app.identify('two words'))).toBe('credential');
    expect(host.fetch).not.toHaveBeenCalled();
    expect(code(await app.identify(ACCESS))).toBe('credential');
  });

  it('throws when the answer names no workspace or no user', async () => {
    for (const answer of [
      viewer({ id: 'me' }),
      viewer({ organization: { id: 'acme', name: 'Acme' } }),
      viewer({ organization: { id: WORKSPACE } }),
      data({ viewer: null }),
    ]) {
      expect((await thrown(() => client(linear(answer)).app.identify(ACCESS))).code).toBe(
        'upstream',
      );
    }
  });
});

describe('asking as a workspace', () => {
  const found = data({ user: { id: MEMBER, active: true, guest: false, app: false } });

  it('uses the token held for that workspace, asked for in lower case', async () => {
    const host = linear(found);
    const { app, get } = client(host);
    await app.member(WORKSPACE.toUpperCase(), MEMBER.toUpperCase());
    expect(get).toHaveBeenCalledWith(WORKSPACE);
    expect(host.calls[0].headers.Authorization).toBe(`Bearer ${ACCESS}`);
    expect(host.calls[0].variables).toEqual({ id: MEMBER });
  });

  it('answers that no credential is held without asking Linear', async () => {
    const cases: Array<Record<string, string | null>> = [
      {},
      { [WORKSPACE]: null },
      { [WORKSPACE]: '' },
    ];
    for (const held of cases) {
      const host = linear(found);
      expect(code(await client(host, { tokens: held }).app.member(WORKSPACE, MEMBER))).toBe(
        'credential',
      );
      expect(host.fetch).not.toHaveBeenCalled();
    }
  });

  it('refuses a workspace or an id that is not one without asking for a token', async () => {
    const host = linear(found);
    const { app, get } = client(host);
    expect(code(await app.member('acme', MEMBER))).toBe('invalid');
    expect(code(await app.member(WORKSPACE, 'me'))).toBe('invalid');
    expect(code(await app.session(WORKSPACE, 'ENG-123'))).toBe('invalid');
    expect(get).not.toHaveBeenCalled();
    expect(host.fetch).not.toHaveBeenCalled();
  });

  it('never refreshes a token by itself', async () => {
    const host = linear({ status: 401, body: {} });
    const { app } = client(host);
    expect(code(await app.member(WORKSPACE, MEMBER))).toBe('credential');
    expect(host.calls).toHaveLength(1);
    expect(host.calls[0].url).toBe('https://api.linear.app/graphql');
  });
});

describe('whether a user is a full member', () => {
  const user = (flags: Record<string, unknown>) => data({ user: { id: MEMBER, ...flags } });
  const ask = async (flags: Record<string, unknown>) => {
    const reply = await client(linear(user(flags))).app.member(WORKSPACE, MEMBER);
    return reply.ok ? reply.value : reply.error.code;
  };

  it('is true only for an active account that is neither a guest nor an app', async () => {
    expect(await ask({ active: true, guest: false, app: false })).toEqual({
      member: true,
      active: true,
      guest: false,
      app: false,
    });
    expect(await ask({ active: true, guest: true, app: false })).toMatchObject({ member: false });
    expect(await ask({ active: true, guest: false, app: true })).toMatchObject({ member: false });
    expect(await ask({ active: false, guest: false, app: false })).toMatchObject({ member: false });
  });

  it('throws when Linear’s answer does not say, rather than guessing a member', async () => {
    for (const flags of [
      {},
      { active: true, guest: false },
      { active: 'yes', guest: false, app: false },
    ]) {
      const error = await thrown(() => client(linear(user(flags))).app.member(WORKSPACE, MEMBER));
      expect(error.code).toBe('upstream');
    }
    expect(
      (await thrown(() => client(linear(data({ user: null }))).app.member(WORKSPACE, MEMBER))).code,
    ).toBe('upstream');
  });

  it('passes on Linear not knowing the user', async () => {
    expect(await client(linear(refused('invalid input'))).app.member(WORKSPACE, MEMBER)).toEqual({
      ok: false,
      error: { code: 'invalid' },
    });
  });
});

describe('reading a session', () => {
  const session = (overrides: Record<string, unknown> = {}) =>
    data({
      agentSession: {
        id: SESSION.toUpperCase(),
        status: 'awaitingInput',
        appUser: { id: APP_USER },
        issue: { id: ISSUE },
        ...overrides,
      },
    });

  it('returns its state, the app user it belongs to and its issue', async () => {
    const host = linear(session());
    expect(await client(host).app.session(WORKSPACE, SESSION.toUpperCase())).toEqual({
      ok: true,
      value: { id: SESSION, status: 'awaitingInput', app: APP_USER, issue: ISSUE },
    });
    expect(host.calls[0]).toMatchObject({ operation: 'Session', variables: { id: SESSION } });
  });

  it('leaves out an issue the session is not attached to', async () => {
    const reply = await client(linear(session({ issue: null }))).app.session(WORKSPACE, SESSION);
    expect(reply.ok && 'issue' in reply.value).toBe(false);
  });

  it('throws for a session that does not read', async () => {
    for (const answer of [
      session({ id: 'x' }),
      session({ status: 'not a status!' }),
      session({ status: null }),
      session({ appUser: null }),
      data({ agentSession: null }),
    ]) {
      expect(
        (await thrown(() => client(linear(answer)).app.session(WORKSPACE, SESSION))).code,
      ).toBe('upstream');
    }
  });
});

describe('saying something into a session', () => {
  const made = data({ agentActivityCreate: { success: true, agentActivity: { id: ACTIVITY } } });

  it('sends a thought, a response, an error and a question as type and body', async () => {
    for (const type of ['thought', 'response', 'error', 'elicitation'] as const) {
      const host = linear(made);
      const reply = await client(host).app.say(WORKSPACE, {
        session: SESSION.toUpperCase(),
        content: { type, body: 'Looking at **the checkout page**.' },
      });
      expect(reply).toEqual({ ok: true, value: ACTIVITY });
      expect(host.calls[0]).toMatchObject({
        operation: 'Say',
        variables: {
          input: {
            agentSessionId: SESSION,
            content: { type, body: 'Looking at **the checkout page**.' },
          },
        },
      });
    }
  });

  it('sends an action with its parameter, and its result once there is one', async () => {
    const host = linear(made);
    const { app } = client(host);
    await app.say(WORKSPACE, {
      session: SESSION,
      content: { type: 'action', action: 'Searching', parameter: 'checkout a11y' },
    });
    await app.say(WORKSPACE, {
      session: SESSION,
      content: {
        type: 'action',
        action: 'Searched',
        parameter: 'checkout a11y',
        result: '3 files',
      },
    });
    expect(host.calls.map((call) => call.variables)).toEqual([
      {
        input: {
          agentSessionId: SESSION,
          content: { type: 'action', action: 'Searching', parameter: 'checkout a11y' },
        },
      },
      {
        input: {
          agentSessionId: SESSION,
          content: {
            type: 'action',
            action: 'Searched',
            parameter: 'checkout a11y',
            result: '3 files',
          },
        },
      },
    ]);
  });

  it('sends nothing the caller’s object carries beyond the named fields', async () => {
    const host = linear(made);
    const content = { type: 'thought' as const, body: 'thinking', token: ACCESS, signal: 'auth' };
    await client(host).app.say(WORKSPACE, { session: SESSION, content });
    expect(host.calls[0].variables).toEqual({
      input: { agentSessionId: SESSION, content: { type: 'thought', body: 'thinking' } },
    });
  });

  it('marks progress as ephemeral, and throws for an answer marked so', async () => {
    const host = linear(made);
    const { app } = client(host);
    await app.say(WORKSPACE, {
      session: SESSION,
      content: { type: 'thought', body: 'thinking' },
      ephemeral: true,
    });
    await app.say(WORKSPACE, {
      session: SESSION,
      content: { type: 'thought', body: 'kept' },
      ephemeral: false,
    });
    await app.say(WORKSPACE, {
      session: SESSION,
      content: { type: 'action', action: 'Searching', parameter: 'files' },
      ephemeral: true,
    });
    expect(host.calls[0].variables).toMatchObject({ input: { ephemeral: true } });
    expect(host.calls[1].variables?.input).not.toHaveProperty('ephemeral');
    expect(host.calls[2].variables).toMatchObject({ input: { ephemeral: true } });
    for (const type of ['response', 'error', 'elicitation'] as const) {
      await expect(
        app.say(WORKSPACE, { session: SESSION, content: { type, body: 'done' }, ephemeral: true }),
      ).rejects.toThrow(RangeError);
    }
    expect(host.calls).toHaveLength(3);
  });

  it('names the activity when the caller chose its id, so a repeat names the same one', async () => {
    const host = linear(made);
    const { app } = client(host);
    const activity = {
      session: SESSION,
      content: { type: 'response' as const, body: 'Done.' },
      id: ACTIVITY.toUpperCase(),
    };
    await app.say(WORKSPACE, activity);
    await app.say(WORKSPACE, activity);
    expect(host.calls.map((call) => (call.variables?.input as { id?: string }).id)).toEqual([
      ACTIVITY,
      ACTIVITY,
    ]);
    const { id: _id, ...unnamed } = activity;
    await app.say(WORKSPACE, unnamed);
    expect(host.calls[2].variables?.input).not.toHaveProperty('id');
  });

  it('refuses a session or an id that is not one without asking Linear', async () => {
    const host = linear(made);
    const { app } = client(host);
    const content = { type: 'thought' as const, body: 'thinking' };
    expect(code(await app.say(WORKSPACE, { session: 'ENG-123', content }))).toBe('invalid');
    expect(code(await app.say(WORKSPACE, { session: SESSION, content, id: 'first' }))).toBe(
      'invalid',
    );
    expect(host.fetch).not.toHaveBeenCalled();
  });

  it('throws when Linear does not confirm the activity', async () => {
    for (const answer of [
      data({ agentActivityCreate: { success: false, agentActivity: { id: ACTIVITY } } }),
      data({ agentActivityCreate: { success: true, agentActivity: null } }),
      data({ agentActivityCreate: null }),
    ]) {
      const error = await thrown(() =>
        client(linear(answer)).app.say(WORKSPACE, {
          session: SESSION,
          content: { type: 'thought', body: 'thinking' },
        }),
      );
      expect(error.code).toBe('upstream');
    }
  });
});

describe('linking a session to a page', () => {
  const updated = data({ agentSessionUpdate: { success: true } });
  const urls = [{ label: 'Conversation', url: 'https://chat.example.com/c/abc', extra: ACCESS }];

  it('adds the links by label and address only', async () => {
    const host = linear(updated);
    expect(await client(host).app.link(WORKSPACE, SESSION.toUpperCase(), urls)).toEqual({
      ok: true,
      value: true,
    });
    expect(host.calls[0]).toMatchObject({ operation: 'Link' });
    expect(host.calls[0].variables).toEqual({
      id: SESSION,
      input: {
        addedExternalUrls: [{ label: 'Conversation', url: 'https://chat.example.com/c/abc' }],
      },
    });
  });

  it('refuses no links or a session that is not one without asking Linear', async () => {
    const host = linear(updated);
    const { app } = client(host);
    expect(code(await app.link(WORKSPACE, SESSION, []))).toBe('invalid');
    expect(code(await app.link(WORKSPACE, 'x', urls))).toBe('invalid');
    expect(host.fetch).not.toHaveBeenCalled();
  });

  it('throws when Linear does not confirm the update', async () => {
    const host = linear(data({ agentSessionUpdate: { success: false } }));
    expect((await thrown(() => client(host).app.link(WORKSPACE, SESSION, urls))).code).toBe(
      'upstream',
    );
  });
});

describe('what Linear refuses', () => {
  const ask = (answer: Answer) => client(linear(answer)).app.session(WORKSPACE, SESSION);

  it('maps Linear’s error types and statuses to stable codes', async () => {
    const cases: Array<[Answer, string]> = [
      [refused('authentication error'), 'credential'],
      [refused('Authentication Error'), 'credential'],
      [{ status: 401, text: 'no' }, 'credential'],
      [refused('forbidden'), 'forbidden'],
      [refused('feature not accessible'), 'forbidden'],
      [{ status: 403, body: {} }, 'forbidden'],
      [refused('invalid input'), 'invalid'],
      [refused('user error'), 'invalid'],
      [refused('ratelimited', 400), 'limited'],
      [{ status: 400, body: { errors: [{ extensions: { code: 'RATELIMITED' } }] } }, 'limited'],
      [{ status: 429, body: {} }, 'limited'],
    ];
    for (const [answer, expected] of cases) {
      expect(code(await ask(answer))).toBe(expected);
    }
  });

  it('carries nothing Linear wrote in a refusal', async () => {
    const reply = await ask(refused('invalid input'));
    expect(JSON.stringify(reply)).toBe('{"ok":false,"error":{"code":"invalid"}}');
  });

  it('throws an outage for an error that is not a refusal, with the status and no text', async () => {
    const cases: Array<[Answer, number]> = [
      [refused('internal error'), 200],
      [refused('lock timeout'), 200],
      [refused('something new'), 200],
      [{ status: 200, body: { errors: [{ message: 'no extensions' }] } }, 200],
      [{ status: 500, body: {} }, 500],
      [{ status: 500, body: { data: { agentSession: { id: SESSION } } } }, 500],
      [{ status: 502, text: '<html>Bad gateway</html>' }, 502],
      [{ status: 400, body: {} }, 400],
      [{ status: 200, text: 'not json' }, 200],
      [{ status: 200, body: { data: null } }, 200],
      [{ status: 200, body: [] }, 200],
    ];
    for (const [answer, status] of cases) {
      const error = await thrown(() => ask(answer));
      expect(error.code).toBe('upstream');
      expect(error.status).toBe(status);
      expect(error.message).toBe('Linear app request failed: upstream');
      expect(error.name).toBe('LinearError');
    }
  });

  it('does not take a partial answer for a whole one', async () => {
    const partial = {
      body: {
        data: { agentSession: { id: SESSION, status: 'active', appUser: { id: APP_USER } } },
        errors: [{ extensions: { type: 'other' } }],
      },
    };
    expect((await thrown(() => ask(partial))).code).toBe('upstream');
  });
});

describe('when Linear limits the app', () => {
  const limited = (headers: Record<string, string> = {}): Answer => ({
    status: 429,
    body: {},
    headers,
  });
  const found = data({ user: { id: MEMBER, active: true, guest: false, app: false } });

  it('waits as long as Retry-After says, in seconds', async () => {
    const reply = await client(linear(limited({ 'retry-after': '12' }))).app.member(
      WORKSPACE,
      MEMBER,
    );
    expect(reply).toEqual({ ok: false, error: { code: 'limited', retryAfterMs: 12_000 } });
  });

  it('else waits until the request window resets, else a minute, and never over an hour', async () => {
    const reset = (headers: Record<string, string>) =>
      client(linear(limited(headers))).app.member(WORKSPACE, MEMBER);
    expect(await reset({ 'x-ratelimit-requests-reset': String(NOW + 90_000) })).toMatchObject({
      error: { retryAfterMs: 90_000 },
    });
    expect(await reset({})).toMatchObject({ error: { retryAfterMs: 60_000 } });
    expect(await reset({ 'retry-after': 'soon' })).toMatchObject({
      error: { retryAfterMs: 60_000 },
    });
    expect(await reset({ 'x-ratelimit-requests-reset': String(NOW - 5) })).toMatchObject({
      error: { retryAfterMs: 60_000 },
    });
    expect(await reset({ 'retry-after': '86400' })).toMatchObject({
      error: { retryAfterMs: 3_600_000 },
    });
    expect(await reset({ 'retry-after': '0.4' })).toMatchObject({ error: { retryAfterMs: 400 } });
  });

  it('holds the workspace back without asking again until the wait is over', async () => {
    const host = linear(limited({ 'retry-after': '30' }), found);
    const clock = { at: NOW };
    const { app, get } = client(host, { clock });
    expect(code(await app.member(WORKSPACE, MEMBER))).toBe('limited');
    clock.at = NOW + 10_000;
    expect(await app.member(WORKSPACE.toUpperCase(), MEMBER)).toEqual({
      ok: false,
      error: { code: 'limited', retryAfterMs: 20_000 },
    });
    expect(host.calls).toHaveLength(1);
    expect(get).toHaveBeenCalledTimes(1);
    clock.at = NOW + 30_000;
    expect(code(await app.member(WORKSPACE, MEMBER))).toBe('ok');
    expect(host.calls).toHaveLength(2);
  });

  it('holds back only the workspace that was limited', async () => {
    const host = linear(limited({ 'retry-after': '30' }), found);
    const { app } = client(host);
    expect(code(await app.member(WORKSPACE, MEMBER))).toBe('limited');
    expect(code(await app.member(OTHER, MEMBER))).toBe('ok');
  });

  it('remembers at most `capacity` paused workspaces, dropping the oldest', async () => {
    const host = linear(limited({ 'retry-after': '30' }), limited({ 'retry-after': '30' }), found);
    const { app } = client(host, { config: { capacity: 1 } });
    await app.member(WORKSPACE, MEMBER);
    await app.member(OTHER, MEMBER);
    expect(code(await app.member(OTHER, MEMBER))).toBe('limited');
    expect(host.calls).toHaveLength(2);
    expect(code(await app.member(WORKSPACE, MEMBER))).toBe('ok');
    expect(host.calls).toHaveLength(3);
  });

  it('keeps a workspace limited again as the newest, so another is dropped before it', async () => {
    const wait = limited({ 'retry-after': '30' });
    const host = linear(wait, wait, wait, wait, wait, found);
    const clock = { at: NOW };
    const third = '99999999-8888-4777-8666-555555555555';
    const fourth = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const held = { [WORKSPACE]: ACCESS, [OTHER]: ACCESS, [third]: ACCESS, [fourth]: ACCESS };
    const { app } = client(host, { clock, tokens: held, config: { capacity: 3 } });
    await app.member(WORKSPACE, MEMBER);
    await app.member(OTHER, MEMBER);
    clock.at = NOW + 30_000;
    await app.member(WORKSPACE, MEMBER);
    await app.member(third, MEMBER);
    await app.member(fourth, MEMBER);
    expect(host.calls).toHaveLength(5);
    expect(code(await app.member(WORKSPACE, MEMBER))).toBe('limited');
    expect(host.calls).toHaveLength(5);
  });

  it('pauses no workspace for a limit on a call that names none', async () => {
    const host = linear(limited({ 'retry-after': '30' }), found);
    const { app } = client(host);
    expect(code(await app.identify(ACCESS))).toBe('limited');
    expect(code(await app.member(WORKSPACE, MEMBER))).toBe('ok');
  });
});
