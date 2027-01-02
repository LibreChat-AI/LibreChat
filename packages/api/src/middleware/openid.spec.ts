import fs from 'node:fs';
import express from 'express';
import request from 'supertest';
import { logger } from '@librechat/data-schemas';
import type { AppConfig, IUser, OIDCTokens } from '@librechat/data-schemas';
import type { Agent, TConversation } from 'librechat-data-provider';
import type { ErrorRequestHandler, Response } from 'express';
import type { UpstreamTokenProvider } from '~/mcp/oauth/obo';
import type { ServerRequest } from '~/types/http';
import {
  bindUpstreamTokens,
  readUpstreamSource,
  readUpstreamTokens,
  refuseUpstreamTokens,
} from '~/auth/openid/upstream';
import {
  createOpenIDTokenRefresh,
  createSpeechOpenIDTokenRefresh,
  refreshUploadSpeechOpenIDToken,
} from './openid';
import { AGENT_QUEUED_TURN_SOURCE, captureChatTurnOrigin } from '~/agents/chat/origin';
import { processMCPEnv, resolveHeaders } from '~/utils/env';
import { OpenIDReauthRequiredError } from '~/utils/oidc';
import { getAgentErrorMetadata } from '~/agents/errors';
import { preProcessGraphTokens } from '~/utils/graph';
import { loadAddedAgent } from '~/agents/added';
import { ErrorController } from './error';

const now = () => Math.floor(Date.now() / 1000);
const BEARER = { Authorization: 'Bearer {{LIBRECHAT_OPENID_ACCESS_TOKEN}}' };
const server = {
  type: 'streamable-http' as const,
  url: 'https://tools.example.test',
  headers: {
    Authorization: 'Bearer {{LIBRECHAT_OPENID_ID_TOKEN}}',
    'X-API-Key': '{{LIBRECHAT_OPENID_ACCESS_TOKEN}}',
  },
};
const FRESH: OIDCTokens = {
  access_token: 'fresh-access-token',
  id_token: 'fresh-id-token',
  refresh_token: 'rotated-refresh-token',
  expires_at: now() + 3600,
};

type Endpoints = NonNullable<AppConfig['endpoints']>;

function custom(name: string, headers?: Record<string, string>) {
  return {
    name,
    apiKey: 'key',
    baseURL: 'https://example.com/v1',
    models: { default: ['m'] },
    headers,
  };
}

/** A gateway that forwards the access token, and a plain endpoint that does not. */
const ENDPOINTS = {
  custom: [custom('gateway', BEARER), custom('plain', { 'X-Org': 'org' })],
} as Endpoints;

/** Azure routes each model to a group; only the east group forwards the access token. */
const AZURE = {
  azureOpenAI: {
    modelGroupMap: { 'gpt-east': { group: 'east' }, 'gpt-west': { group: 'west' } },
    groupMap: { east: { additionalHeaders: BEARER, models: {} }, west: { models: {} } },
  },
} as unknown as Endpoints;

function makeUser(tokens: OIDCTokens = { access_token: 'stale', expires_at: now() - 60 }): IUser {
  return {
    id: 'user-1',
    provider: 'openid',
    openidId: 'oidc-sub-1',
    federatedTokens: tokens,
  } as IUser;
}

function makeReq({
  user = makeUser(),
  endpoints = ENDPOINTS,
  tools,
  provider = 'gateway',
  model = 'model',
  addedConvo,
  resolvedAddedAgent,
  authStrategy = 'openidJwt',
}: {
  user?: IUser;
  endpoints?: Endpoints;
  tools?: string[];
  provider?: string;
  model?: string;
  addedConvo?: { endpoint?: string; model?: string; agent_id?: string; spec?: string };
  resolvedAddedAgent?: Pick<Agent, 'provider' | 'model'>;
  authStrategy?: string;
} = {}): ServerRequest {
  const agent = Promise.resolve({ id: 'agent-1', provider, model, tools } as Agent);
  return {
    user,
    authStrategy,
    resolvedAddedAgent,
    config: { endpoints },
    body: { endpointOption: { agent, addedConvo } },
  } as unknown as ServerRequest;
}

function queued(options: Parameters<typeof makeReq>[0] = {}) {
  const user = makeUser({});
  const req = makeReq({ ...options, user, authStrategy: 'jwt' });
  captureChatTurnOrigin(req, {
    triggered: true,
    body: { agentContinuationAdmission: { source: AGENT_QUEUED_TURN_SOURCE } },
  });
  return { req, user };
}

/** A person's turn in a process that has no tokens of theirs and asks for them. */
function handedOver(
  provide: UpstreamTokenProvider,
  options: Parameters<typeof makeReq>[0] = {},
): { req: ServerRequest; user: IUser } {
  const user = makeUser();
  user.federatedTokens = undefined;
  const req = makeReq({ ...options, user });
  captureChatTurnOrigin(req, { triggered: false });
  bindUpstreamTokens(req, 'user-1', provide);
  return { req, user };
}

function idToken(exp = now() + 600) {
  const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url');
  return 'header.' + payload + '.signature';
}

/** A saved agent the access check did not cache, as it does not for administrators. */
const SAVED_AGENT = 'agent_saved';

function setup(
  result: () => Promise<OIDCTokens | null>,
  getAgent: (filter: { id: string }) => Promise<Agent | null> = async () => null,
) {
  const provider = jest.fn(result);
  const createOpenIDSessionTokenProvider = jest.fn(() => provider);
  const middleware = createOpenIDTokenRefresh({
    createOpenIDSessionTokenProvider,
    getAgent: jest.fn(getAgent),
    getAccessibleMCPServers: async () => ({
      trusted: { ...server, source: 'yaml' },
      graph: {
        ...server,
        source: 'yaml',
        headers: { Authorization: 'Bearer {{LIBRECHAT_GRAPH_ACCESS_TOKEN}}' },
      },
      personal: { ...server, source: 'user' },
      plugin: { ...server, source: 'plugin' },
      oauth: { ...server, source: 'yaml', headers: BEARER, oauth: { client_id: 'configured' } },
      admin: {
        ...server,
        source: 'yaml',
        headers: BEARER,
        apiKey: { source: 'admin', key: 'operator-key', authorization_type: 'bearer' },
      },
      'team_mcp_docs!': {
        type: 'streamable-http',
        url: 'https://docs.example.test',
        obo: { scopes: 'read' },
      },
      other: { type: 'streamable-http', url: 'https://other.example.test' },
    }),
  });
  const res = {} as Response;
  const run = async (req: ServerRequest) => {
    const next = jest.fn();
    await middleware(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    return next.mock.calls[0][0] as unknown;
  };
  return { provider, createOpenIDSessionTokenProvider, res, run, middleware };
}

describe('createOpenIDTokenRefresh', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
  });

  afterEach(() => {
    warn.mockRestore();
    delete process.env.GATEWAY_AUTHORIZATION;
  });

  it.each([
    ['lost', 403, 'OPENID_REAUTH_REQUIRED'],
    ['empty', 403, 'OPENID_REAUTH_REQUIRED'],
    ['expired-id', 403, 'OPENID_REAUTH_REQUIRED'],
    ['timeout', 503, 'MCP_AUTHENTICATION_REFRESH_FAILED'],
  ] as const)(
    'reports queued session failure (%s) to the trigger host',
    async (failure, status, code) => {
      const { middleware } = setup(async () => null);
      const { req, user } = queued({ tools: ['read_mcp_trusted'] });
      bindUpstreamTokens(req, user.id, async () => {
        if (failure === 'empty') return null;
        if (failure === 'expired-id') return { ...FRESH, id_token: idToken(now() - 10) };
        throw Object.assign(new Error('private details'), {
          code: failure === 'timeout' ? 'ETIMEDOUT' : 'OPENID_REFRESH_OWNERSHIP_LOST',
        });
      });
      const app = express();
      app.post('/', (_req, res, next) => middleware(req, res, next));
      const onError: ErrorRequestHandler = (error, request, response, next) => {
        ErrorController(error, request, response, next);
      };
      app.use(onError);
      const response = await request(app).post('/').expect(status);
      expect(response.body.code).toBe(code);
      expect(response.text).not.toContain('private details');
    },
  );

  it('allows a queued turn after sign-out when its only MCP entry is a server pin', async () => {
    const { middleware } = setup(async () => null);
    const { req, user } = queued({ provider: 'plain', tools: ['sys__server__sys_mcp_trusted'] });
    bindUpstreamTokens(req, user.id, async () => null);
    const app = express();
    app.post(
      '/',
      (_req, res, next) => middleware(req, res, next),
      (_req, res) => {
        res.sendStatus(204);
      },
    );
    const response = await request(app).post('/');
    expect(response.status).toBe(204);
  });

  it('stops queued retries if only a child needs a lost session', async () => {
    const { run } = setup(async () => null);
    const { req, user } = queued({ provider: 'plain' });
    bindUpstreamTokens(req, user.id, async () => null);
    await expect(run(req)).resolves.toBeUndefined();
    const prepare = readUpstreamSource(req, user)?.prepare;
    const failure = await prepare?.({ provider: 'gateway', model: 'm' } as Agent).catch(
      getAgentErrorMetadata,
    );
    expect(failure).toEqual({ status: 403, code: 'OPENID_REAUTH_REQUIRED' });
  });

  it.each(['trusted', 'personal', 'plugin', 'oauth', 'admin'])(
    'loads queued credentials only for effective, trusted MCP templates (%s)',
    async (name) => {
      const { run } = setup(async () => null);
      const { req, user } = queued({ provider: 'plain', tools: ['read_mcp_' + name] });
      const id = idToken();
      bindUpstreamTokens(req, user.id, async (options) => ({
        ...FRESH,
        id_token: options?.forceRefresh ? id : idToken(now() - 10),
      }));
      await expect(run(req)).resolves.toBeUndefined();
      if (name !== 'trusted') {
        expect(user.federatedTokens).toEqual({});
        return;
      }
      expect(processMCPEnv({ options: server, user })).toMatchObject({
        headers: { Authorization: 'Bearer ' + id, 'X-API-Key': 'fresh-access-token' },
      });
    },
  );

  it.each([true, false])(
    'uses a separate queued summarizer only when enabled (%s)',
    async (enabled) => {
      const { run } = setup(async () => null);
      const { req, user } = queued({ provider: 'plain' });
      Object.assign(req.config!, {
        summarization: { enabled, provider: 'gateway', model: 'summary' },
      });
      bindUpstreamTokens(req, user.id, async () => ({ ...FRESH, id_token: idToken() }));
      await run(req);
      if (!enabled) {
        expect(user.federatedTokens).toEqual({});
        return;
      }
      expect(resolveHeaders({ headers: BEARER, user })).toEqual({
        Authorization: 'Bearer fresh-access-token',
      });
    },
  );

  it('supplies a Graph exchange when only the MCP server needs a credential', async () => {
    const { run } = setup(async () => null);
    const { req, user } = queued({ provider: 'plain', tools: ['read_mcp_graph'] });
    bindUpstreamTokens(req, user.id, async () => ({ ...FRESH, id_token: idToken() }));
    await run(req);
    await expect(
      preProcessGraphTokens(
        { headers: { Authorization: 'Bearer {{LIBRECHAT_GRAPH_ACCESS_TOKEN}}' } },
        {
          user,
          graphTokenResolver: async (_user, access) => ({
            access_token: 'graph-' + access,
            token_type: 'Bearer',
            expires_in: 600,
            scope: 'read',
          }),
        },
      ),
    ).resolves.toEqual({ headers: { Authorization: 'Bearer graph-fresh-access-token' } });
  });

  it.each([true, false])(
    'supplies queued ID headers with an access header set to %s',
    async (access) => {
      const { run } = setup(async () => null);
      const headers = { ...(access && BEARER), 'X-ID': '{{LIBRECHAT_OPENID_ID_TOKEN}}' };
      const endpoints = { custom: [custom('gateway', headers)] } as Endpoints;
      const { req, user } = queued({ endpoints });
      const id = idToken();
      let current: OIDCTokens = { ...FRESH, id_token: id };
      bindUpstreamTokens(req, user.id, async (options) =>
        !access && !options?.forceRefresh && current.id_token
          ? { ...current, id_token: idToken(now() - 10) }
          : current,
      );
      await expect(run(req)).resolves.toBeUndefined();
      expect(resolveHeaders({ headers, user })).toEqual({
        ...(access && { Authorization: 'Bearer fresh-access-token' }),
        'X-ID': id,
      });
      expect(user.federatedTokens?.refresh_token).toBeUndefined();
      current = { access_token: 'rotated', expires_at: now() + 600 };
      await expect(readUpstreamTokens(req, user)?.()).resolves.toEqual(current);
    },
  );

  describe('for a person whose turn runs in another process', () => {
    it('asks for their tokens where the endpoint needs them', async () => {
      const { run, provider } = setup(async () => null);
      const provide = jest.fn(async () => FRESH);
      const { req, user } = handedOver(provide);
      await expect(run(req)).resolves.toBeUndefined();
      expect(user.federatedTokens).toMatchObject({ access_token: 'fresh-access-token' });
      expect(provide).toHaveBeenCalledTimes(1);
      expect(provider).not.toHaveBeenCalled();
    });

    it('sends the browser to sign in again, not the trigger host', async () => {
      const { run } = setup(async () => null);
      const failing = handedOver(async () => {
        throw new Error('gone');
      });
      await expect(run(failing.req)).resolves.toMatchObject({ statusCode: 401 });
    });

    it('asks once where only a title or a child may need them, and goes on without', async () => {
      const { run } = setup(async () => null);
      const provide = jest.fn(async (): Promise<OIDCTokens> => {
        throw new Error('gone');
      });
      await expect(run(handedOver(provide, { provider: 'plain' }).req)).resolves.toBeUndefined();
      expect(provide).toHaveBeenCalledTimes(1);

      const endpoints = { custom: [custom('plain')] } as Endpoints;
      const none = handedOver(provide, { provider: 'plain', endpoints });
      await expect(run(none.req)).resolves.toBeUndefined();
      expect(provide).toHaveBeenCalledTimes(1);
    });

    it('refuses an OBO tool at once when their session has no tokens', async () => {
      const { run } = setup(async () => null);
      const turn = (tool: string) =>
        handedOver(refuseUpstreamTokens, { provider: 'plain', tools: [tool] }).req;
      await expect(run(turn('read_mcp_other'))).resolves.toBeUndefined();
      await expect(run(turn('read_mcp_team_mcp_docs!'))).resolves.toMatchObject({
        statusCode: 401,
      });
    });
  });

  it('asks the browser to refresh before accepting an OBO turn after the session lapses', async () => {
    const { run } = setup(async () => null);
    const turn = (tool: string) =>
      Object.assign(
        makeReq({
          provider: 'plain',
          user: makeUser({ refresh_token: 'cookie-refresh-token' }),
          tools: [tool],
        }),
        { session: {}, headers: { authorization: 'Bearer current-id-token' } },
      );
    await expect(run(turn('read_mcp_other'))).resolves.toBeUndefined();
    await expect(run(turn('read_mcp_team_mcp_docs'))).resolves.toMatchObject({ statusCode: 401 });
    await expect(run(turn('read_mcp_team_mcp_docs!'))).resolves.toMatchObject({ statusCode: 401 });
  });

  it('refreshes an expired access token before the turn forwards it to its endpoint', async () => {
    const { run, res, createOpenIDSessionTokenProvider } = setup(async () => FRESH);
    const req = makeReq();
    expect(() => resolveHeaders({ headers: BEARER, user: req.user })).toThrow(
      OpenIDReauthRequiredError,
    );

    await expect(run(req)).resolves.toBeUndefined();

    expect(createOpenIDSessionTokenProvider).toHaveBeenCalledWith({
      req,
      res,
      user: req.user,
      tokenPreference: 'access_token',
    });
    expect(req.user?.federatedTokens).toEqual(FRESH);
    expect(resolveHeaders({ headers: BEARER, user: req.user, stripUnresolved: true })).toEqual({
      Authorization: 'Bearer fresh-access-token',
    });
  });

  it('keeps the stored ID and refresh tokens when the session returns only an access token', async () => {
    const { run } = setup(async () => ({ access_token: 'fresh', expires_at: now() + 600 }));
    const req = makeReq({
      user: makeUser({
        access_token: 'stale',
        id_token: 'stored-id-token',
        refresh_token: 'stored-refresh-token',
        expires_at: now() - 60,
      }),
    });

    await expect(run(req)).resolves.toBeUndefined();

    expect(req.user?.federatedTokens).toEqual({
      access_token: 'fresh',
      id_token: 'stored-id-token',
      refresh_token: 'stored-refresh-token',
      expires_at: expect.any(Number),
    });
  });

  it('refuses the turn with a 401 when the session can no longer refresh', async () => {
    const cause = new Error('refresh_token=secret-value rejected');
    const { run } = setup(async () => {
      throw cause;
    });
    const req = makeReq({ user: makeUser({ refresh_token: 'cookie-refresh-token' }) });

    const error = (await run(req)) as OpenIDReauthRequiredError;

    expect(error).toBeInstanceOf(OpenIDReauthRequiredError);
    expect(error.statusCode).toBe(401);
    expect(error.cause).toBe(cause);
    expect(error.message).not.toContain('secret-value');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-value');
    expect(req.user?.federatedTokens).toEqual({ refresh_token: 'cookie-refresh-token' });
  });

  it('refuses the turn when the session has no access token to offer', async () => {
    const { run } = setup(async () => null);

    await expect(run(makeReq())).resolves.toBeInstanceOf(OpenIDReauthRequiredError);
  });

  it('refuses the turn when the session returns an access token that is already expired', async () => {
    const { run } = setup(async () => ({ access_token: 'expired', expires_at: now() - 5 }));

    await expect(run(makeReq())).resolves.toBeInstanceOf(OpenIDReauthRequiredError);
  });

  it('leaves a current access token alone', async () => {
    const { run, provider } = setup(async () => FRESH);
    const user = makeUser({ access_token: 'current', expires_at: now() + 600 });

    await expect(run(makeReq({ user }))).resolves.toBeUndefined();

    expect(provider).not.toHaveBeenCalled();
    expect(user.federatedTokens?.access_token).toBe('current');
  });

  it.each<[string, Parameters<typeof makeReq>[0]]>([
    ['the turn uses an endpoint that does not forward the access token', { provider: 'plain' }],
    ['the turn uses Bedrock, which sends no configured headers', { provider: 'bedrock' }],
    [
      'the Azure group of the turn model does not forward the token',
      { provider: 'azureOpenAI', model: 'gpt-west', endpoints: AZURE },
    ],
    [
      'only the ID token is forwarded',
      {
        endpoints: {
          custom: [custom('gateway', { 'X-Id': '{{LIBRECHAT_OPENID_ID_TOKEN}}' })],
        } as Endpoints,
      },
    ],
    [
      'shared headers forward the token but custom endpoints do not send them',
      { endpoints: { all: { headers: BEARER }, custom: [custom('gateway')] } as Endpoints },
    ],
    [
      'the endpoint overrides a shared header that forwards the token',
      {
        provider: 'openAI',
        endpoints: {
          all: { headers: BEARER },
          openAI: { headers: { authorization: 'Bearer static-gateway-key' } },
        } as Endpoints,
      },
    ],
    [
      'the custom endpoint takes its base URL from the user, so its headers are withheld',
      {
        endpoints: {
          custom: [{ ...custom('gateway', BEARER), baseURL: 'user_provided' }],
        } as Endpoints,
      },
    ],
    [
      "the added conversation's saved agent uses an endpoint that does not forward the token",
      {
        provider: 'plain',
        addedConvo: { agent_id: SAVED_AGENT },
        resolvedAddedAgent: { provider: 'plain', model: 'm' },
      },
    ],
    ['the request was not authenticated by OpenID token reuse', { authStrategy: 'jwt' }],
    ['no endpoint forwards the access token', { endpoints: { custom: [custom('gateway')] } }],
  ])('does not touch the session when %s', async (_label, options) => {
    const { run, createOpenIDSessionTokenProvider } = setup(async () => {
      throw new Error('the session must not be consulted');
    });

    await expect(run(makeReq(options))).resolves.toBeUndefined();

    expect(createOpenIDSessionTokenProvider).not.toHaveBeenCalled();
  });

  it.each<[string, Parameters<typeof makeReq>[0]]>([
    [
      'the generic token placeholder',
      { endpoints: { custom: [custom('gateway', { 'X-T': '{{LIBRECHAT_OPENID_TOKEN}}' })] } },
    ],
    [
      'an environment variable that holds the placeholder',
      {
        endpoints: {
          custom: [custom('gateway', { Authorization: '${GATEWAY_AUTHORIZATION}' })],
        } as Endpoints,
      },
    ],
    [
      'an Ollama endpoint configured under another case',
      { provider: 'ollama', endpoints: { custom: [custom('Ollama', BEARER)] } },
    ],
    [
      "the added conversation's saved agent, cached by the access check",
      {
        provider: 'plain',
        addedConvo: { agent_id: SAVED_AGENT },
        resolvedAddedAgent: { provider: 'gateway', model: 'm' },
      },
    ],
    [
      'the added conversation of a multi-response turn',
      { provider: 'plain', addedConvo: { endpoint: 'gateway' } },
    ],
    [
      'headers shared by the built-in endpoints',
      { provider: 'openAI', endpoints: { all: { headers: BEARER } } as Endpoints },
    ],
    [
      'the OpenAI endpoint',
      { provider: 'openAI', endpoints: { openAI: { headers: BEARER } } as Endpoints },
    ],
    [
      'a built-in endpoint',
      { provider: 'anthropic', endpoints: { anthropic: { headers: BEARER } } as Endpoints },
    ],
    [
      'the Azure group of the turn model',
      { provider: 'azureOpenAI', model: 'gpt-east', endpoints: AZURE },
    ],
  ])('refreshes when %s forwards the access token', async (_label, options) => {
    process.env.GATEWAY_AUTHORIZATION = 'Bearer {{LIBRECHAT_OPENID_ACCESS_TOKEN}}';
    const { run, provider } = setup(async () => FRESH);

    await expect(run(makeReq(options))).resolves.toBeUndefined();

    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('refreshes for the model an enforced spec gives the added conversation', async () => {
    const { run, provider } = setup(async () => FRESH);
    const req = makeReq({
      provider: 'plain',
      endpoints: { ...ENDPOINTS, ...AZURE } as Endpoints,
      addedConvo: { endpoint: 'azureOpenAI', model: 'gpt-west', spec: 'east' },
    });
    /** `loadAddedAgent` runs the preset's model, which the east group serves. */
    (req.config as AppConfig).modelSpecs = {
      enforce: true,
      list: [
        { name: 'east', label: 'East', preset: { endpoint: 'azureOpenAI', model: 'gpt-east' } },
      ],
    } as AppConfig['modelSpecs'];

    await expect(run(req)).resolves.toBeUndefined();

    expect(provider).toHaveBeenCalledTimes(1);
  });

  it("reads the added conversation's saved agent once, for itself and the turn", async () => {
    const saved = { id: SAVED_AGENT, provider: 'gateway', model: 'm' } as Agent;
    const getAgent = jest.fn(async () => saved);
    const { run, provider } = setup(async () => FRESH, getAgent);
    const addedConvo = { agent_id: SAVED_AGENT };
    const req = makeReq({ provider: 'plain', addedConvo });

    await expect(run(req)).resolves.toBeUndefined();

    expect(getAgent).toHaveBeenCalledWith({ id: SAVED_AGENT });
    expect(provider).toHaveBeenCalledTimes(1);
    const turnRead = jest.fn(async () => null);
    /** The same request object, so the turn sees what the middleware cached on it. */
    const turnReq = req as unknown as Parameters<typeof loadAddedAgent>[0]['req'];
    const added = await loadAddedAgent(
      { req: turnReq, conversation: addedConvo as TConversation },
      { getAgent: turnRead, getMCPServerTools: jest.fn() },
    );
    expect(added?.provider).toBe('gateway');
    expect(turnRead).not.toHaveBeenCalled();
    expect(getAgent).toHaveBeenCalledTimes(1);
  });

  it('ends the request at the error handler when the added agent cannot be read', async () => {
    const failure = new Error('database unavailable');
    const getAgent = jest.fn(async () => {
      throw failure;
    });
    const { run, createOpenIDSessionTokenProvider } = setup(async () => FRESH, getAgent);
    const req = makeReq({ provider: 'plain', addedConvo: { agent_id: SAVED_AGENT } });

    await expect(run(req)).resolves.toBe(failure);

    expect(createOpenIDSessionTokenProvider).not.toHaveBeenCalled();
    expect(
      (req as ServerRequest & { resolvedAddedAgent?: Agent }).resolvedAddedAgent,
    ).toBeUndefined();
  });
});

describe('createSpeechOpenIDTokenRefresh', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  function setupSpeech(target: 'tts' | 'stt', result: () => Promise<OIDCTokens | null>) {
    const provider = jest.fn(result);
    const createOpenIDSessionTokenProvider = jest.fn(() => provider);
    const middleware = createSpeechOpenIDTokenRefresh({
      createOpenIDSessionTokenProvider,
      target,
    });
    const res = {} as Response;
    const run = async (req: ServerRequest) => {
      const next = jest.fn();
      await middleware(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      return next.mock.calls[0][0] as unknown;
    };
    return { provider, createOpenIDSessionTokenProvider, run };
  }

  it('refreshes an expired OpenID access token when speech.tts.openai.headers forwards it', async () => {
    const { provider, run } = setupSpeech('tts', async () => FRESH);
    const user = makeUser();
    const req = {
      method: 'POST',
      user,
      authStrategy: 'openidJwt',
      config: {
        speech: {
          tts: {
            openai: {
              apiKey: 'sk-provider',
              model: 'tts-1',
              voices: ['alloy'],
              headers: { 'x-user-token': 'Bearer {{LIBRECHAT_OPENID_ACCESS_TOKEN}}' },
            },
          },
        },
      },
    } as unknown as ServerRequest;

    await expect(run(req)).resolves.toBeUndefined();
    expect(provider).toHaveBeenCalledTimes(1);
    expect(user.federatedTokens?.access_token).toBe('fresh-access-token');
  });

  it('skips refresh when the OpenID placeholder is in an Authorization header shadowed by apiKey', async () => {
    const { provider, run } = setupSpeech('tts', async () => FRESH);
    const req = {
      method: 'POST',
      user: makeUser(),
      authStrategy: 'openidJwt',
      config: {
        speech: {
          tts: {
            openai: {
              apiKey: 'sk-provider',
              model: 'tts-1',
              voices: ['alloy'],
              headers: { authorization: 'Bearer {{LIBRECHAT_OPENID_ACCESS_TOKEN}}' },
            },
          },
        },
      },
    } as unknown as ServerRequest;

    await expect(run(req)).resolves.toBeUndefined();
    expect(provider).not.toHaveBeenCalled();

    const unsetVar = 'UNSET_OPENID_SPEECH_KEY_SPEC';
    delete process.env[unsetVar];
    const user = makeUser();
    const keylessReq = {
      ...req,
      user,
      config: {
        speech: {
          tts: {
            openai: {
              apiKey: `\${${unsetVar}}`,
              model: 'tts-1',
              voices: ['alloy'],
              headers: { authorization: 'Bearer {{LIBRECHAT_OPENID_ACCESS_TOKEN}}' },
            },
          },
        },
      },
    } as unknown as ServerRequest;
    await expect(run(keylessReq)).resolves.toBeUndefined();
    expect(provider).toHaveBeenCalledTimes(1);
    expect(user.federatedTokens?.access_token).toBe('fresh-access-token');
  });

  it('passes OpenIDReauthRequiredError to next and unlinks staged audio when STT refresh fails', async () => {
    const unlink = jest.spyOn(fs.promises, 'unlink').mockResolvedValue(undefined);
    try {
      const { run } = setupSpeech('stt', async () => {
        throw new Error('refresh revoked');
      });
      const req = {
        method: 'POST',
        user: makeUser(),
        authStrategy: 'openidJwt',
        file: { path: '/tmp/staged-dictation.webm', mimetype: 'audio/webm' },
        config: {
          speech: {
            stt: {
              openai: {
                apiKey: 'sk-provider',
                model: 'whisper-1',
                headers: { 'x-user-token': '{{LIBRECHAT_OPENID_ACCESS_TOKEN}}' },
              },
            },
          },
        },
      } as unknown as ServerRequest;

      await expect(run(req)).resolves.toBeInstanceOf(OpenIDReauthRequiredError);
      expect(unlink).toHaveBeenCalledWith('/tmp/staged-dictation.webm');
    } finally {
      unlink.mockRestore();
    }
  });

  it('refreshes expired tokens for audio uploads routed to context STT and skips non-STT routes', async () => {
    const provider = jest.fn(async () => FRESH);
    const createOpenIDSessionTokenProvider = jest.fn(() => provider);
    const res = {} as Response;
    const baseConfig = {
      speech: {
        stt: {
          openai: {
            apiKey: 'sk-provider',
            model: 'whisper-1',
            headers: { 'x-user-token': '{{LIBRECHAT_OPENID_ACCESS_TOKEN}}' },
          },
        },
      },
    };

    const codeReq = {
      method: 'POST',
      user: makeUser(),
      authStrategy: 'openidJwt',
      file: { mimetype: 'audio/mpeg', path: '/tmp/clip.mp3' },
      config: baseConfig,
    } as unknown as ServerRequest;
    await expect(
      refreshUploadSpeechOpenIDToken({
        req: codeReq,
        res,
        endpoint: 'openAI',
        toolResource: 'execute_code',
        ocrConfigured: false,
        ragConfigured: false,
        createOpenIDSessionTokenProvider,
      }),
    ).resolves.toBeUndefined();
    expect(provider).not.toHaveBeenCalled();

    const nativeReq = {
      method: 'POST',
      user: makeUser(),
      authStrategy: 'openidJwt',
      file: { mimetype: 'audio/mpeg', path: '/tmp/clip.mp3' },
      config: baseConfig,
    } as unknown as ServerRequest;
    await expect(
      refreshUploadSpeechOpenIDToken({
        req: nativeReq,
        res,
        endpoint: 'google',
        toolResource: undefined,
        ocrConfigured: false,
        ragConfigured: false,
        createOpenIDSessionTokenProvider,
      }),
    ).resolves.toBeUndefined();
    expect(provider).not.toHaveBeenCalled();

    const textReq = {
      method: 'POST',
      user: makeUser(),
      authStrategy: 'openidJwt',
      file: { mimetype: 'text/plain', path: '/tmp/note.txt' },
      config: baseConfig,
    } as unknown as ServerRequest;
    await expect(
      refreshUploadSpeechOpenIDToken({
        req: textReq,
        res,
        endpoint: 'openAI',
        toolResource: 'context',
        ocrConfigured: false,
        ragConfigured: false,
        createOpenIDSessionTokenProvider,
      }),
    ).resolves.toBeUndefined();
    expect(provider).not.toHaveBeenCalled();

    const sttUser = makeUser();
    const sttReq = {
      method: 'POST',
      user: sttUser,
      authStrategy: 'openidJwt',
      file: { mimetype: 'audio/mpeg', path: '/tmp/clip.mp3' },
      config: baseConfig,
    } as unknown as ServerRequest;
    await expect(
      refreshUploadSpeechOpenIDToken({
        req: sttReq,
        res,
        endpoint: 'openAI',
        toolResource: 'context',
        ocrConfigured: false,
        ragConfigured: false,
        createOpenIDSessionTokenProvider,
      }),
    ).resolves.toBeUndefined();
    expect(provider).toHaveBeenCalledTimes(1);
    expect(sttUser.federatedTokens?.access_token).toBe('fresh-access-token');

    const failingProvider = jest.fn(async () => {
      throw new Error('refresh revoked');
    });
    await expect(
      refreshUploadSpeechOpenIDToken({
        req: {
          method: 'POST',
          user: makeUser(),
          authStrategy: 'openidJwt',
          file: { mimetype: 'audio/mpeg', path: '/tmp/clip.mp3' },
          config: baseConfig,
        } as unknown as ServerRequest,
        res,
        endpoint: 'openAI',
        toolResource: 'context',
        ocrConfigured: false,
        ragConfigured: false,
        createOpenIDSessionTokenProvider: jest.fn(() => failingProvider),
      }),
    ).rejects.toBeInstanceOf(OpenIDReauthRequiredError);
  });
});
