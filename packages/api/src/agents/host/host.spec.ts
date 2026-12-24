import express from 'express';
import { createServer } from 'node:http';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { RunHandoverRequest } from './handover';
import type { RunHostTarget } from './client';
import type { TurnRequest } from './turn';
import {
  restorePrivateText,
  readSealedPrivateText,
  requirePrivateTextAdmission,
} from '~/protection/private/submission';
import { putResponseToolParameters, takeResponseToolParameters } from '~/middleware/sanitize';
import { createRunHandover, parseRunHandover, RUN_HANDOVER_VERSION } from './handover';
import { readFixedDispatch, restoreFixedDispatch } from '~/schedules/dispatch';
import { createRunIntake, getRunTicket, requireServiceToken } from './intake';
import { readChatTurnOrigin, restoreChatTurnOrigin } from '../chat/origin';
import { createPrivateTextCipher } from '~/protection/private/crypto';
import { FIXED_STOP_HEADER } from '~/schedules/private';
import { mintRunTicket, readRunTicket } from './ticket';
import { createRunIngress } from './ingress';

const token = 'service-token-'.repeat(4);
const secret = 'web-only-secret';
const chatPath = '/api/agents/v1/chat/completions';
const textKey = 'ab'.repeat(32);
const servers: Server[] = [];

async function listen(app: RequestHandler): Promise<string> {
  const server = createServer(app as Parameters<typeof createServer>[1]);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }),
  );
});

const signIn: RequestHandler = (req, _res, next) => {
  const request = req as RunHandoverRequest;
  request.user = { id: 'user-1', role: 'USER' } as RunHandoverRequest['user'];
  request.tenantId = 'tenant-1';
  request.requestId = 'request-1';
  request.apiKeyId = 'key-1';
  request.apiKeyMCPStrict = false;
  request.apiKeyOwnChatsOnly = true;
  next();
};

/** A web process whose own route must stay unused while a host is set. */
async function web(
  target?: RunHostTarget,
  local: RequestHandler = (_req, res) => void res.send('here'),
) {
  const ingress = createRunIngress({ signingSecret: () => secret });
  ingress.configure(target);
  const app = express();
  app.use(express.json(), signIn);
  app.post(chatPath, ingress.handOver('chat.completions'), local);
  app.post('/api/agents/v1/responses', ingress.handOver('responses'), local);
  return listen(app);
}

async function host(run: RequestHandler, tokens = [token]) {
  const intake = createRunIntake({
    findUser: async (id) =>
      id === 'user-1' ? ({ _id: id, role: 'USER', name: 'Loaded' } as unknown as IUser) : null,
    admitWorker: async (_req, res) => {
      res.json({ worker: true });
    },
    turns: { getTextKey: () => textKey },
  });
  const app = express();
  app.use(requireServiceToken(tokens), express.json());
  app.post(chatPath, intake('chat.completions'), run);
  app.post('/api/agents/v1/responses', intake('responses'), run);
  app.post('/api/agents/chat', intake('chat'), run);
  return listen(app);
}

const post = (origin: string, body: unknown, init: RequestInit = {}, path = chatPath) =>
  fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-caller' },
    body: JSON.stringify(body),
    ...init,
  });

describe('a run in one process', () => {
  it('is the next step of its route', async () => {
    const response = await post(await web(), { model: 'agent-1' });
    expect(await response.text()).toBe('here');
  });
});

describe('a chat turn on a host', () => {
  const turnPath = '/api/agents/chat/agents';
  const fire = {
    kind: 'schedule' as const,
    schedule: { scheduleId: 'schedule-1', scheduledFor: '2026-01-01T00:00:00.000Z', manual: false },
    delivery: { agentTrigger: { event: { type: 'schedule.occurrence' } } },
    concurrencyExempt: true as const,
  };

  /** The web process's chat route, after the steps that say who sent the turn. */
  async function chatWeb(target: RunHostTarget, ingress: RequestHandler) {
    const runs = createRunIngress({ signingSecret: () => secret });
    runs.configure(target);
    const app = express();
    app.use(express.json(), signIn, ingress);
    app.use('/api/agents/chat', runs.handOver('chat'), (_req, res) => void res.send('here'));
    app.use(((error, _req, res, _next) => {
      res.status(500).json({ error: String(error) });
    }) as ErrorRequestHandler);
    return listen(app);
  }

  it('is the turn it was, with what its ingress established', async () => {
    const dispatch = {
      scheduleId: 'schedule-1',
      scheduledFor: new Date('2026-01-01T00:00:00.000Z'),
      userId: 'user-1',
      conversationId: 'chat-1',
      deliveryKey: 'delivery-1',
      agentId: 'agent-1',
      anchor: 'anchor-1',
    };
    const sealed = {
      userId: 'user-1',
      tenantId: 'tenant-1',
      revision: 'revision-1',
      text: 'Write to [EMAIL_1]',
      envelope: createPrivateTextCipher(textKey).seal('Write to a@b.c', ['user-1']),
    };
    let seen: Record<string, unknown> = {};
    const url = await host((req, res) => {
      const turn = req as TurnRequest & RunHandoverRequest;
      const ticket = getRunTicket() ?? '';
      seen = {
        path: req.path,
        query: req.query,
        originalUrl: req.originalUrl,
        origin: readChatTurnOrigin(req),
        dispatch: readFixedDispatch(req),
        sealed: readSealedPrivateText(req),
        strategy: turn.authStrategy,
        tokens: turn.user?.federatedTokens,
        session: turn.sessionID,
        ticket: readRunTicket(ticket, secret),
        shown: Buffer.from(ticket.split('.')[1], 'base64url').toString().includes('session-1'),
        protocol: req.headers['x-librechat-generation-protocol'],
        stop: req.headers[FIXED_STOP_HEADER],
        cookie: req.headers.cookie,
      };
      res.cookie('host', '1').json({ streamId: 'chat-1' });
    });
    let kept: object | undefined;
    const origin = await chatWeb({ url, token }, (req, res, next) => {
      kept = req;
      restoreChatTurnOrigin(req, fire);
      restoreFixedDispatch(req, dispatch);
      restorePrivateText(req, sealed, textKey);
      Object.assign(req, { authStrategy: 'openidJwt', sessionID: 'session-1' });
      Object.assign((req as RunHandoverRequest).user ?? {}, {
        federatedTokens: { access_token: 'live' },
      });
      res.cookie('web', '1');
      next();
    });
    const response = await post(
      origin,
      { text: sealed.text },
      {
        headers: {
          'content-type': 'application/json',
          'x-librechat-generation-protocol': '2',
          [FIXED_STOP_HEADER]: 'private',
          cookie: 'refreshToken=secret',
        },
      },
      `${turnPath}?from=link&generationProtocolVersion=1`,
    );

    expect(await response.json()).toEqual({ streamId: 'chat-1' });
    expect(response.headers.getSetCookie().map((cookie) => cookie.split(';')[0])).toEqual([
      'web=1',
      'host=1',
    ]);
    expect(seen).toEqual({
      path: '/agents',
      query: { generationProtocolVersion: '1' },
      originalUrl: `${turnPath}?generationProtocolVersion=1`,
      origin: fire,
      dispatch,
      sealed,
      strategy: 'openidJwt',
      tokens: undefined,
      session: undefined,
      ticket: {
        runId: 'request-1',
        userId: 'user-1',
        tenantId: 'tenant-1',
        authStrategy: 'openidJwt',
        sessionId: 'session-1',
      },
      shown: false,
      protocol: '2',
      stop: 'private',
      cookie: undefined,
    });
    /* The run decides about the private text; nobody is kept waiting for it here. */
    await expect(requirePrivateTextAdmission(kept)).rejects.toThrow();
  });

  it.each([
    ['', {}],
    ['?generationProtocolVersion=2', { generationProtocolVersion: '2' }],
    ['?generationProtocolVersion=', { generationProtocolVersion: '' }],
    ['?generationProtocolVersion=2&generationProtocolVersion=1', { generationProtocolVersion: '' }],
    ['?generationProtocolVersion[$ne]=2', {}],
  ])('keeps of its query only the protocol version: %s', async (query, expected) => {
    let seen: unknown;
    const url = await host((req, res) => {
      seen = req.query;
      res.json({});
    });
    const origin = await chatWeb({ url, token }, (req, _res, next) => {
      restoreChatTurnOrigin(req, fire);
      next();
    });
    await post(origin, { text: 'Hi' }, {}, turnPath + query);
    expect({ ...(seen as object) }).toEqual(expected);
  });

  it('is not handed over while nobody has said who sent it', async () => {
    const run = jest.fn();
    const url = await host(run);
    const origin = await chatWeb({ url, token }, (_req, _res, next) => next());
    const response = await post(origin, { text: 'Hi' }, {}, turnPath);
    expect(response.status).toBe(500);
    expect(run).not.toHaveBeenCalled();
  });

  it('is refused by the host without its origin', () => {
    const turn = { path: '/agents' };
    const record = {
      version: RUN_HANDOVER_VERSION,
      protocol: 'chat',
      requestId: 'request-1',
      headers: {},
      body: {},
      ticket: 'ticket',
      caller: { userId: 'user-1' },
    };
    const invalid = { ok: false, error: { code: 'invalid_run_handover' } };
    expect(parseRunHandover(record)).toEqual(invalid);
    expect(parseRunHandover({ ...record, turn })).toEqual(invalid);
    const known = { ...turn, origin: { kind: 'user' } };
    expect(parseRunHandover({ ...record, turn: known }).ok).toBe(true);
    expect(parseRunHandover({ ...record, protocol: 'responses', turn: known })).toEqual(invalid);
  });

  it('asks the browser to wait and send it again when no host is there', async () => {
    const person: RequestHandler = (req, _res, next) => {
      restoreChatTurnOrigin(req, { kind: 'user' });
      next();
    };
    const origin = await chatWeb({ url: 'http://127.0.0.1:1', token }, person);
    const response = await post(origin, { text: 'Hi' }, {}, turnPath);
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('1');
    expect(await response.json()).toMatchObject({ code: 'SERVER_NOT_READY' });
  });

  it.each([
    [503, 'SERVER_NOT_READY', { clientRequestId: 'request-1' }],
    [502, 'agent_run_outcome_unknown', {}],
  ])('answers %i when the host is lost after it was sent', async (status, code, body) => {
    const url = await host((req) => void req.socket.destroy());
    const origin = await chatWeb({ url, token }, (req, _res, next) => {
      restoreChatTurnOrigin(req, { kind: 'user' });
      next();
    });
    const response = await post(origin, body, {}, '/api/agents/chat/resume');
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ code });
  });
});

describe('a run on a host', () => {
  it('arrives as the request it was, for a user read again, without any credential', async () => {
    let seen: Record<string, unknown> = {};
    const url = await host((req, res) => {
      const request = req as RunHandoverRequest;
      seen = {
        body: req.body,
        path: req.originalUrl,
        name: request.user?.name,
        id: request.user?.id,
        tenantId: request.tenantId,
        requestId: request.requestId,
        apiKeyId: request.apiKeyId,
        strict: request.apiKeyMCPStrict,
        ownChatsOnly: request.apiKeyOwnChatsOnly,
        authorization: req.headers.authorization,
        ticket: readRunTicket(getRunTicket() ?? '', secret),
      };
      res.status(201).set('x-run', 'yes').json({ done: true });
    });
    const body = { model: 'agent-1', messages: [{ role: 'user', content: 'Hi' }] };
    const response = await post(await web({ url, token }), body);

    expect(response.status).toBe(201);
    expect(response.headers.get('x-run')).toBe('yes');
    expect(await response.json()).toEqual({ done: true });
    expect(seen).toEqual({
      body,
      path: chatPath,
      name: 'Loaded',
      id: 'user-1',
      tenantId: 'tenant-1',
      requestId: 'request-1',
      apiKeyId: 'key-1',
      strict: false,
      ownChatsOnly: true,
      authorization: undefined,
      ticket: { runId: 'request-1', userId: 'user-1', tenantId: 'tenant-1' },
    });
  });

  it('streams each piece as it is written', async () => {
    let finish = () => {};
    const url = await host((_req, res) => {
      res.setHeader('content-type', 'text/event-stream');
      res.write('data: 1\n\n');
      finish = () => res.end('data: 2\n\n');
    });
    const response = await post(await web({ url, token }), {});
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    expect(decoder.decode((await reader.read()).value)).toBe('data: 1\n\n');
    finish();
    expect(decoder.decode((await reader.read()).value)).toBe('data: 2\n\n');
    expect((await reader.read()).done).toBe(true);
  });

  it('learns that its caller has left', async () => {
    const closed = new Promise<void>((resolve) => {
      void host((_req, res) => {
        res.write('data: 1\n\n');
        res.once('close', resolve);
      }).then(async (url) => {
        const controller = new AbortController();
        const response = await post(await web({ url, token }), {}, { signal: controller.signal });
        await response.body!.getReader().read();
        controller.abort();
      });
    });
    await expect(closed).resolves.toBeUndefined();
  });

  it.each([
    ['a run', chatPath],
    ['a queued response', '/api/agents/v1/responses'],
  ])('starts nothing for %s whose caller left before it was handed over', async (_name, path) => {
    const reached = jest.fn();
    const ingress = createRunIngress({ signingSecret: () => secret });
    ingress.configure({ url: await listen(reached), token });
    let left = () => {};
    let done = () => {};
    const arrived = new Promise<void>((resolve) => (left = resolve));
    const settled = new Promise<void>((resolve) => (done = resolve));
    const app = express();
    app.use(express.json(), signIn);
    /* The caller is still being signed in when they leave. */
    app.use((_req, res, next) => {
      res.once('close', () => next());
      left();
    });
    app.post(chatPath, (req, res, next) => {
      ingress.handOver('chat.completions')(req, res, next);
      setTimeout(done, 200);
    });
    app.post('/api/agents/v1/responses', async (req, res) => {
      const claims = { purpose: 'responses_background' as const, responseId: 'response-1' };
      const owner = { userId: 'user-1', sourceKeyId: 'key-1' };
      expect(await ingress.handOverWorker(req, res, { ...claims, ...owner })).toBe(true);
      setTimeout(done, 200);
    });
    const origin = await listen(app);
    const controller = new AbortController();
    const sent = post(origin, {}, { signal: controller.signal }, path).catch(() => undefined);
    await arrived;
    controller.abort();
    await Promise.all([sent, settled]);
    expect(reached).not.toHaveBeenCalled();
  });

  it('answers when the run could not even be asked for', async () => {
    const run = jest.fn();
    const origin = await web({ url: await host(run), token: 'not\nfor a header' });
    expect((await post(origin, {})).status).toBe(500);
    expect(run).not.toHaveBeenCalled();
  });

  it('keeps a slow reader from filling the memory of the web process', async () => {
    const piece = Buffer.alloc(1024 * 1024, 'a');
    let written = 0;
    let blocked = () => {};
    const stalled = new Promise<void>((resolve) => (blocked = resolve));
    const url = await host(async (_req, res) => {
      while (written < 200) {
        written += 1;
        if (res.write(piece)) continue;
        const drained = await Promise.race([
          new Promise<boolean>((resolve) => res.once('drain', () => resolve(true))),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 500)),
        ]);
        if (!drained) break;
      }
      blocked();
    });
    const controller = new AbortController();
    await post(await web({ url, token }), {}, { signal: controller.signal });
    await stalled;
    expect(written).toBeLessThan(200);
    controller.abort();
  });

  it('says that nothing started when no host answers', async () => {
    const gone = await listen(express());
    await new Promise((resolve) => servers.pop()!.close(resolve));
    const local = jest.fn();
    const response = await post(await web({ url: gone, token }, local), {});
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('1');
    expect(await response.json()).toMatchObject({ error: { code: 'agent_host_unavailable' } });
    expect(local).not.toHaveBeenCalled();
  });

  it('sends a run once and says that its outcome is unknown when the connection breaks', async () => {
    const run = jest.fn<void, Parameters<RequestHandler>>((req) => {
      req.socket.destroy();
    });
    const response = await post(await web({ url: await host(run), token }), {});
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: 'agent_run_outcome_unknown' } });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('cuts off an answer whose connection breaks, so that it does not look complete', async () => {
    const url = await host((req, res) => {
      res.write('data: 1\n\n', () => setTimeout(() => req.socket.destroy(), 20));
    });
    const response = await post(await web({ url, token }), {});
    await expect(response.text()).rejects.toThrow();
  });

  it('carries withheld function schemas next to the body', async () => {
    let seen: unknown;
    const url = await host((req, res) => {
      seen = takeResponseToolParameters(req).map(({ tool, parameters }) => ({
        same: tool === req.body.tools[1],
        parameters,
      }));
      res.json({ tools: req.body.tools });
    });
    const ingress = createRunIngress({ signingSecret: () => secret });
    ingress.configure({ url, token });
    const app = express();
    app.use(express.json(), signIn, (req, _res, next) => {
      putResponseToolParameters(req, [
        { tool: req.body.tools[1], parameters: { $defs: { a: { type: 'string' } } } },
      ]);
      next();
    });
    app.post('/api/agents/v1/responses', ingress.handOver('responses'));
    const tools = [
      { type: 'function', name: 'a' },
      { type: 'function', name: 'b' },
    ];
    const response = await post(await listen(app), { tools }, {}, '/api/agents/v1/responses');
    expect(await response.json()).toEqual({ tools });
    expect(seen).toEqual([{ same: true, parameters: { $defs: { a: { type: 'string' } } } }]);
  });

  it('leaves a response asked for in the background to the web process', async () => {
    const run = jest.fn();
    const origin = await web({ url: await host(run), token });
    const response = await post(origin, { background: true }, {}, '/api/agents/v1/responses');
    expect(await response.text()).toBe('here');
    expect(run).not.toHaveBeenCalled();
  });
});

describe('what a host accepts', () => {
  const run = jest.fn<void, Parameters<RequestHandler>>((_req, res) => {
    res.json({});
  });
  const record = createRunHandover(
    { headers: {}, body: {}, user: { id: 'user-1' } } as unknown as RunHandoverRequest,
    { protocol: 'chat.completions', requestId: 'request-1', ticket: 'ticket' },
  );
  const send = async (body: unknown, authorization: string, tokens?: string[]) =>
    post(await host(run, tokens), body, {
      headers: { 'content-type': 'application/json', authorization },
    });

  beforeEach(() => run.mockClear());

  it('accepts either of two tokens while one replaces the other', async () => {
    const next = 'next-service-token-'.repeat(3);
    for (const given of [token, next]) {
      expect((await send(record, `Bearer ${given}`, [next, token])).status).toBe(200);
    }
  });

  it.each([
    ['no token', '', record, 401, 'invalid_service_token'],
    ['a wrong token', `Bearer ${token}x`, record, 401, 'invalid_service_token'],
    [
      'an unknown version',
      `Bearer ${token}`,
      { ...record, version: RUN_HANDOVER_VERSION + 1 },
      503,
      'unsupported_run_handover',
    ],
    [
      'both a caller and a queued response',
      `Bearer ${token}`,
      {
        ...record,
        worker: {
          purpose: 'responses_background',
          responseId: 'response-1',
          userId: 'user-2',
          sourceKeyId: 'key-1',
        },
      },
      400,
      'invalid_run_handover',
    ],
    [
      'the record of another protocol',
      `Bearer ${token}`,
      { ...record, protocol: 'responses' },
      400,
      'invalid_run_handover',
    ],
    [
      'a user who is gone',
      `Bearer ${token}`,
      { ...record, caller: { userId: 'user-2' } },
      401,
      'run_user_unavailable',
    ],
  ])('refuses %s and starts nothing', async (_name, authorization, body, status, code) => {
    const response = await send(body, authorization);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
    expect(run).not.toHaveBeenCalled();
  });

  it('does not start with a short token', () => {
    expect(() => requireServiceToken(['short'])).toThrow('at least');
    expect(() => requireServiceToken([])).toThrow('at least');
    expect(() => requireServiceToken([`${token}é`])).toThrow('ASCII');
  });

  it('reads back what was written', () => {
    expect(parseRunHandover(JSON.parse(JSON.stringify(record)))).toEqual({
      ok: true,
      value: record,
    });
  });
});

describe('a run ticket', () => {
  it('names its run only under the secret it was signed with', () => {
    const claims = { runId: 'run-1', userId: 'user-1' };
    const ticket = mintRunTicket(claims, secret);
    expect(readRunTicket(ticket, secret)).toEqual(claims);
    expect(readRunTicket(ticket, 'another')).toBeNull();
    expect(readRunTicket('nonsense', secret)).toBeNull();
  });
});
