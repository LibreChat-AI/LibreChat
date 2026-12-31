import { Keyv } from 'keyv';
import express from 'express';
import { Socket } from 'node:net';
import { createServer } from 'node:http';
import { logger } from '@librechat/data-schemas';
import type { ErrorRequestHandler, Request, RequestHandler, Response } from 'express';
import type { IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { MessageReaders } from '../hooks/source';
import type { RunHandoverRequest } from './handover';
import type { ChatTurnOrigin } from '../chat/origin';
import type { RunSignIn, RunTicket } from './ticket';
import type { RunHostTarget } from './client';
import type { TurnRequest } from './turn';
import {
  restorePrivateText,
  readSealedPrivateText,
  requirePrivateTextAdmission,
} from '~/protection/private/submission';
import {
  createRunHandover,
  packRunGrant,
  parseRunHandover,
  restoreRunRequest,
  RUN_HANDOVER_VERSION,
} from './handover';
import { DISCORD_EVENT_SOURCE, readChatTurnOrigin, restoreChatTurnOrigin } from '../chat/origin';
import { putResponseToolParameters, takeResponseToolParameters } from '~/middleware/sanitize';
import { createTextKey, createUserTextCipher } from '~/protection/private/crypto';
import { readFixedDispatch, restoreFixedDispatch } from '~/schedules/dispatch';
import { getMessageReaders, getRunGrant, getRunTicket } from './context';
import { digestToken, mintRunTicket, readRunTicket } from './ticket';
import { createRunIntake, requireServiceToken } from './intake';
import { readUpstreamTokens } from '~/auth/openid/upstream';
import { FIXED_STOP_HEADER } from '~/schedules/private';
import { setPluginHookSource } from '../hooks/source';
import { createTurnSignInReader } from './person';
import { createTicketLedger } from './ledger';
import { createRunIngress } from './ingress';
import { announceTurn } from './generation';
import { deriveRunKeys } from './keys';
import { wasNotTaken } from './taken';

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

const person = (fields: Partial<IUser> = {}) =>
  ({ id: 'user-1', role: 'USER', provider: 'openid', ...fields }) as RunHandoverRequest['user'];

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

const readTurnSignIn = createTurnSignInReader({ readQueuedSession: async () => undefined });
const grant = {
  keys: deriveRunKeys(textKey, 'tenant-1'),
  settings: new Map([['v3:sealed', 'opened']]),
};
const balance = { enabled: true, startBalance: 500 };
const readGrant = jest.fn(async () => ({ ...grant, balance }));

/** Who calls, beyond what `signIn` sets, and who is told that the run is over. */
interface Caller {
  identity?: Partial<RunHandoverRequest>;
  end?: (ticketId: string) => Promise<void>;
  listReaders?: () => MessageReaders | undefined;
}

/** A web process whose own route must stay unused while a host is set. */
async function web(
  target?: RunHostTarget,
  local: RequestHandler = (_req, res) => void res.send('here'),
  { identity, end = async () => {}, listReaders }: Caller = {},
) {
  const tickets = { end, follow: async () => {} };
  const ingress = createRunIngress({
    signingSecret: () => secret,
    readTurnSignIn,
    readGrant,
    listReaders,
    tickets,
  });
  ingress.configure(target);
  const app = express();
  app.use(express.json(), signIn, (req, _res, next) => {
    Object.assign(req, identity);
    next();
  });
  app.post(chatPath, ingress.handOver('chat.completions'), local);
  app.post('/api/agents/v1/responses', ingress.handOver('responses'), local);
  return listen(app);
}

const givenTokens = async () => ({ access_token: 'given' });

async function host(
  run: RequestHandler,
  tokens = [token],
  admitWorker = async (_req: Request, res: Response) => void res.json({ worker: true }),
  tickets?: ReturnType<typeof createTicketLedger>,
) {
  const intake = createRunIntake({
    tickets,
    findUser: async (id) =>
      id === 'user-1' ? ({ _id: id, role: 'USER', name: 'Loaded' } as unknown as IUser) : null,
    admitWorker,
    turns: { signIn: () => ({ source: () => givenTokens }) },
  });
  const app = express();
  app.use(requireServiceToken(tokens), express.json());
  app.post(chatPath, intake('chat.completions'), run);
  app.post('/api/agents/v1/responses', intake('responses'), run);
  app.post('/api/agents/chat', intake('chat'), run);
  return listen(app);
}

/** An address where `connect` decides what happens, so that no other program can answer there. */
function intercept(connect: (socket: Socket) => void) {
  const port = 9;
  const attempt = jest.fn(connect);
  const real = Socket.prototype.connect;
  const spy = jest.spyOn(Socket.prototype, 'connect').mockImplementation(function (
    this: Socket,
    ...args: unknown[]
  ) {
    if (!JSON.stringify(args).includes(`"port":${port},`)) return Reflect.apply(real, this, args);
    /** As the real one does; otherwise the first write already fails. */
    Object.assign(this, { connecting: true });
    attempt(this);
    return this;
  });
  return { url: `http://127.0.0.1:${port}`, attempt, restore: () => spy.mockRestore() };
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
  const discord = { source: { type: DISCORD_EVENT_SOURCE } };
  const turnPath = '/api/agents/chat/agents';
  const fire = {
    kind: 'schedule' as const,
    schedule: { scheduleId: 'schedule-1', scheduledFor: '2026-01-01T00:00:00.000Z', manual: false },
    delivery: { agentTrigger: { event: { type: 'schedule.occurrence' } } },
    concurrencyExempt: true as const,
  };

  /** The web process's chat route, after the steps that say who sent the turn. */
  async function chatWeb(
    target: RunHostTarget,
    ingress: RequestHandler,
    dependencies: Partial<Parameters<typeof createRunIngress>[0]> = {},
  ) {
    const runs = createRunIngress({
      signingSecret: () => secret,
      readTurnSignIn,
      readGrant,
      tickets: { end: async () => {}, follow: async () => {} },
      ...dependencies,
    });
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
    const ownKey = createTextKey();
    const sealed = {
      userId: 'user-1',
      tenantId: 'tenant-1',
      revision: 'revision-1',
      text: 'Write to [EMAIL_1]',
      envelope: createUserTextCipher(ownKey).seal('Write to a@b.c', ['revision-1']),
      key: ownKey.toString('base64'),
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
        provides: readUpstreamTokens(turn, turn.user) === givenTokens,
        ticket: readRunTicket(ticket, secret),
        grant: getRunGrant(),
        shown: /session-1|live/.test(Buffer.from(ticket.split('.')[1], 'base64url').toString()),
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
      Object.assign(req, {
        authStrategy: 'openidJwt',
        sessionID: 'session-1',
        session: { openidTokens: { refreshToken: 'long' }, cookie: { expires: new Date(5000) } },
      });
      Object.assign((req as RunHandoverRequest).user ?? {}, {
        federatedTokens: { access_token: 'live', refresh_token: 'long' },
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
    expect(readGrant).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', tenantId: 'tenant-1' }),
    );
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
        ticketId: expect.any(String),
        issuedAt: expect.any(Number),
        turn: true,
        balance,
        signIn: {
          kind: 'person',
          person: {
            session: { id: 'session-1', lapsesAt: 5000 },
            tokens: { access_token: 'live' },
          },
        },
      },
      grant,
      provides: true,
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

  describe('and its ticket', () => {
    const openid = { provider: 'openid', openidId: 'subject' };
    type Sent = { sign?: object; user?: object; origin?: ChatTurnOrigin };

    /** Sends one turn and tells what the web process kept about its ticket. */
    async function send(
      { sign, user, origin = { kind: 'user' } }: Sent,
      answer: RequestHandler,
      readTurn = readTurnSignIn,
    ) {
      const store = new Keyv();
      const tickets = createTicketLedger({ open: () => store });
      let ticket: RunTicket | null = null;
      const url = await host(
        (req, res, next) => {
          ticket = readRunTicket(getRunTicket() ?? '', secret);
          answer(req, res, next);
        },
        undefined,
        undefined,
        tickets,
      );
      const from = await chatWeb(
        { url, token },
        (req, _res, next) => {
          restoreChatTurnOrigin(req, origin);
          Object.assign(req, { apiKeyId: undefined }, sign);
          Object.assign((req as RunHandoverRequest).user ?? {}, openid, user);
          next();
        },
        {
          readTurnSignIn: readTurn,
          tickets,
        },
      );
      const response = await post(from, { text: 'Hi' }, {}, turnPath);
      await response.text();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const run = ticket as RunTicket | null;
      const noted = run && (await tickets.read(run.ticketId));
      return { noted, response, ticket: run };
    }

    const session = { openidTokens: { accessToken: 'live' }, cookie: {} };
    const typed = {
      sign: { authStrategy: 'openidJwt', sessionID: 'session-1', session },
      user: { federatedTokens: { access_token: 'live' } },
    };

    it.each<[string, Sent]>([
      ['a person with a live sign-in', typed],
      ['a local account', { user: { provider: 'local' } }],
    ])('ends for %s with the generation it began, which stays here', async (_name, sent) => {
      const begun = { streamId: 'chat 1:ü', createdAt: 1234 };
      const { noted, response } = await send(sent, (req, res) => {
        announceTurn(req, res, begun);
        res.json({});
      });
      expect(noted).toEqual(begun);
      expect([...response.headers.keys()].filter((name) => name.includes('generation'))).toEqual(
        [],
      );
    });

    it('keeps the generation when the first reply is lost', async () => {
      const begun = { streamId: 'chat', createdAt: 1234 };
      const { noted, response } = await send(typed, (req, res) => {
        announceTurn(req, res, begun);
        res.destroy();
      });
      expect(response.status).toBe(502);
      expect(noted).toEqual(begun);
    });

    it('ends with the answer of a turn that began none', async () => {
      const { noted } = await send(typed, (_req, res) => void res.status(409).json({}));
      expect(noted).toEqual(expect.any(Number));
    });

    it.each<[string, Sent, RunSignIn | undefined]>([
      [
        'a request with its tokens in cookies, where no session is kept',
        { ...typed, sign: { ...typed.sign, session: undefined } },
        { kind: 'person', person: { tokens: { access_token: 'live' } } },
      ],
      [
        'a session that was signed out of',
        { ...typed, sign: { ...typed.sign, session: { cookie: {} } } },
        undefined,
      ],
      [
        'a request whose own bearer is the token',
        {
          sign: { ...typed.sign, session: { cookie: {} } },
          user: { federatedTokens: { access_token: 'sk-caller' } },
        },
        { kind: 'person', person: { tokens: { access_token: 'sk-caller' } } },
      ],
      ['a person with another sign-in', { sign: { authStrategy: 'jwt' } }, undefined],
      ['a schedule', { origin: fire }, { kind: 'automations' }],
      [
        'a message from a channel',
        { origin: { kind: 'event', delivery: { agentTrigger: { event: discord } } } },
        { kind: 'channels' },
      ],
      ['a schedule of a local account', { origin: fire, user: { provider: 'local' } }, undefined],
      ['a key', { sign: { apiKeyId: 'key-1' } }, { kind: 'apiKey' }],
    ])('names the sign-in of %s', async (_name, sent, signIn) => {
      const { ticket } = await send(sent, (_req, res) => void res.json({}));
      expect(ticket?.signIn).toEqual(signIn);
    });

    it('names the session a queued turn was sent from, or the turn is not handed over', async () => {
      const queued: Sent = { origin: { kind: 'queued' } };
      const answer: RequestHandler = (_req, res) => void res.json({});
      const read = jest.fn(async () => () => 'session-2');
      const known = createTurnSignInReader({ readQueuedSession: read });
      expect((await send(queued, answer, known)).ticket?.signIn).toEqual({
        kind: 'person',
        person: { session: { id: 'session-2' } },
      });
      read.mockRejectedValueOnce(new Error('store'));
      const { ticket, response } = await send(queued, answer, known);
      expect(ticket).toBeNull();
      expect(response.status).toBe(503);
    });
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
      grant: packRunGrant(grant),
    };
    const invalid = { ok: false, error: { code: 'invalid_run_handover' } };
    expect(parseRunHandover(record)).toEqual(invalid);
    expect(parseRunHandover({ ...record, turn })).toEqual(invalid);
    const known = { ...turn, origin: { kind: 'user' } };
    expect(parseRunHandover({ ...record, turn: known }).ok).toBe(true);
    expect(parseRunHandover({ ...record, protocol: 'responses', turn: known })).toEqual(invalid);
  });

  it('has a version of its own only with private text under a key of its writer', async () => {
    const key = createTextKey().toString('base64');
    const sealed = {
      userId: 'user-1',
      tenantId: '',
      revision: 'revision-1',
      text: 'Write to [EMAIL_1]',
      envelope: 'v2:sealed',
    };
    const handedOver = async (privateText?: typeof sealed & { key?: string }) => {
      const records: Record<string, unknown>[] = [];
      const started = jest.fn();
      const release = express();
      /** The run process of a release that knows version 1 only. */
      release.post('/*path', express.json(), (req, res) => {
        records.push(req.body);
        if (req.body.version !== 1) {
          res.status(503).json({ error: { code: 'unsupported_run_handover' } });
          return;
        }
        started();
        res.json({});
      });
      const url = await listen(release);
      const origin = await chatWeb({ url, token }, (req, _res, next) => {
        restoreChatTurnOrigin(req, { kind: 'user' });
        if (privateText) restorePrivateText(req, privateText, textKey);
        next();
      });
      const response = await post(origin, { text: 'Hi' }, {}, turnPath);
      expect(records).toHaveLength(1);
      return { record: records[0], status: response.status, started: started.mock.calls.length };
    };

    const plain = await handedOver();
    expect(plain).toMatchObject({ record: { version: 1 }, status: 200, started: 1 });
    const shared = await handedOver(sealed);
    expect(shared).toMatchObject({ record: { version: 1 }, status: 200, started: 1 });
    const own = await handedOver({ ...sealed, key });
    expect(own).toMatchObject({ record: { version: 2 }, status: 503, started: 0 });

    const invalid = { ok: false, error: { code: 'invalid_run_handover' } };
    expect(parseRunHandover(own.record).ok).toBe(true);
    expect(parseRunHandover({ ...own.record, version: 1 })).toEqual(invalid);
    expect(parseRunHandover({ ...shared.record, version: 2 })).toEqual(invalid);
    expect(parseRunHandover({ ...plain.record, version: 2 })).toEqual(invalid);
    const short = { ...sealed, key: key.slice(0, 40) };
    const turn = { path: '/agents', origin: { kind: 'user' }, privateText: short };
    expect(parseRunHandover({ ...own.record, turn })).toEqual(invalid);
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

  describe('while the two processes are of different releases', () => {
    const typed: RequestHandler = (req, _res, next) => {
      restoreChatTurnOrigin(req, { kind: 'user' });
      next();
    };

    /** A web process in front of a host that knows another version until `update` is called. */
    async function apart(run: RequestHandler) {
      const url = await host(run);
      let version: number | undefined = 1000;
      const older = express();
      older.use(express.json(), async (req, res) => {
        const answer = await fetch(`${url}${req.originalUrl}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: req.headers.authorization ?? '',
          },
          body: JSON.stringify({ ...req.body, ...(version && { version }) }),
        });
        res.status(answer.status).set('retry-after', answer.headers.get('retry-after') ?? '');
        res.type('json').send(await answer.text());
      });
      const ended: string[] = [];
      const tickets = { end: async (id: string) => void ended.push(id), follow: async () => {} };
      const origin = await chatWeb({ url: await listen(older), token }, typed, { tickets });
      return {
        ended,
        send: () => post(origin, { text: 'Hi', clientRequestId: 'request-1' }, {}, turnPath),
        update: () => {
          version = undefined;
        },
      };
    }

    it('asks the browser to wait and send it again, and starts it once', async () => {
      const run = jest.fn((_req: Request, res: Response) => void res.json({ streamId: 'chat-1' }));
      const { ended, send, update } = await apart(run);
      for (let tries = 1; tries <= 2; tries++) {
        const response = await send();
        expect(response.status).toBe(503);
        expect(response.headers.get('retry-after')).toBe('1');
        expect(await response.json()).toEqual({
          code: 'SERVER_NOT_READY',
          error: 'Agent runs are unavailable right now.',
        });
        expect(ended).toHaveLength(tries);
      }
      expect(run).not.toHaveBeenCalled();

      update();
      const response = await send();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ streamId: 'chat-1' });
      expect(run).toHaveBeenCalledTimes(1);
    });

    it.each<[string, number, object | string]>([
      ['of the turn itself', 503, { error: { code: 'run_admission_unavailable' } }],
      ['that only mentions it', 503, { error: { message: 'unsupported_run_handover' } }],
      ['that is no JSON', 503, 'unsupported_run_handover'],
      ['with another status', 409, { error: { code: 'unsupported_run_handover' } }],
      ['that is long', 503, { error: { code: 'other', message: 'x'.repeat(5000) } }],
    ])('passes on a refusal %s as it is', async (_name, status, body) => {
      const url = await host((_req, res) => void res.status(status).set('x-own', '1').send(body));
      const response = await post(
        await chatWeb({ url, token }, typed),
        { text: 'Hi', clientRequestId: 'request-1' },
        {},
        turnPath,
      );
      expect(response.status).toBe(status);
      expect(response.headers.get('x-own')).toBe('1');
      expect(await response.text()).toBe(typeof body === 'string' ? body : JSON.stringify(body));
    });

    it.each([
      ['a chat turn', turnPath],
      ['an API run', chatPath],
    ])('tells the queue that %s was not taken', async (_name, path) => {
      const other: RequestHandler = (_req, res) =>
        void res.status(503).json({ error: { code: 'unsupported_run_handover' } });
      const url = await listen(express().use(other));
      const target = { url, token };
      const origin = await (path === chatPath ? web(target) : chatWeb(target, typed));
      const response = await post(origin, { text: 'Hi', clientRequestId: 'request-1' }, {}, path);
      expect(response.status).toBe(503);
      expect(response.headers.get('x-lc-run-not-taken')).toBe('1');
    });

    it.each([1024, 1025])('checks a chunked refusal of %i bytes', async (size) => {
      const body = JSON.stringify({ error: { code: 'unsupported_run_handover' } }).padEnd(size);
      const url = await listen(
        express().use((_req, res) => {
          res.writeHead(503);
          res.write(body.slice(0, 20));
          res.end(body.slice(20));
        }),
      );
      const origin = await chatWeb({ url, token }, typed);
      const response = await post(origin, { text: 'Hi' }, {}, turnPath);
      expect(response.status).toBe(503);
      expect(response.headers.get('x-lc-run-not-taken')).toBe(size === 1024 ? '1' : null);
      if (size > 1024) expect(await response.text()).toBe(body);
    });

    it('passes on that a run process was not ready, and does not believe it of another answer', async () => {
      for (const [status, told] of [
        [503, '1'],
        [500, null],
      ] as const) {
        const url = await host(
          (_req, res) =>
            void res.status(status).set('x-lc-run-not-taken', '1').json({ code: 'any' }),
        );
        const origin = await chatWeb({ url, token }, typed);
        const response = await post(origin, { text: 'Hi', clientRequestId: 'r-1' }, {}, turnPath);
        expect(response.status).toBe(status);
        expect(response.headers.get('x-lc-run-not-taken')).toBe(told);
      }
    });

    it('cuts off a refusal whose connection breaks', async () => {
      const url = await host((_req, res) => {
        res.writeHead(503, { 'content-length': '200' }).write('{"error":');
        setTimeout(() => res.destroy(), 20);
      });
      const origin = await chatWeb({ url, token }, typed);
      await expect(post(origin, { text: 'Hi' }, {}, turnPath)).rejects.toThrow();
    });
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
    /** It may have started, so queued work does not wait for another process with it. */
    expect(response.headers.get('x-lc-run-not-taken')).toBeNull();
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
      ticket: {
        runId: 'request-1',
        userId: 'user-1',
        tenantId: 'tenant-1',
        ip: '127.0.0.1',
        ticketId: expect.any(String),
        balance,
        issuedAt: expect.any(Number),
      },
    });
  });

  it('says which plugins read messages, in a record that an older host refuses', async () => {
    const readers: MessageReaders = {
      hooks: [{ plugin: 'Guard', demand: 'deny' }, { plugin: 'Audit' }],
      onGuardFailure: 'allow',
    };
    const seen: Array<MessageReaders | undefined> = [];
    const url = await host((_req, res) => {
      seen.push(getMessageReaders());
      res.json({});
    });
    const target = { url, token };
    await post(await web(target, undefined, { listReaders: () => readers }), { model: 'agent-1' });
    await post(await web(target, undefined, { listReaders: () => undefined }), {});
    expect(seen).toStrictEqual([readers, undefined]);

    const input = {
      protocol: 'chat.completions' as const,
      requestId: 'request-1',
      ticket: 'ticket',
      grant: packRunGrant(grant),
    };
    const req = { headers: {}, body: {}, user: person() } as unknown as RunHandoverRequest;
    const plain = createRunHandover(req, input);
    const read = createRunHandover(req, { ...input, readers });
    expect([plain.version, read.version]).toEqual([RUN_HANDOVER_VERSION, 3]);
    expect(parseRunHandover(read).ok).toBe(true);
    const invalid = { ok: false, error: { code: 'invalid_run_handover' } };
    expect(parseRunHandover({ ...read, version: 1 })).toEqual(invalid);
    expect(parseRunHandover({ ...plain, version: 3 })).toEqual(invalid);
    expect(parseRunHandover({ ...read, readers: { hooks: [] } })).toEqual(invalid);
  });

  it('carries the selected UI language when the lang cookie differs from Accept-Language', () => {
    const input = {
      protocol: 'chat.completions' as const,
      requestId: 'request-1',
      ticket: 'ticket',
      grant: packRunGrant(grant),
    };
    const req = {
      headers: { 'accept-language': 'en' },
      cookies: { lang: 'nl-NL' },
      body: {},
      user: person(),
    } as unknown as RunHandoverRequest;
    const handover = createRunHandover(req, input);
    expect(handover.uiLanguage).toBe('nl-NL');
    expect(handover.headers['accept-language']).toBe('en');
    expect(parseRunHandover(handover)).toEqual({ ok: true, value: handover });

    const restored = { headers: {}, body: {} } as unknown as RunHandoverRequest;
    restoreRunRequest(restored, handover);
    expect(restored.uiLanguage).toBe('nl-NL');
    expect(restored.cookies).toBeUndefined();
  });

  it.each<[string, Partial<RunHandoverRequest>, RunSignIn]>([
    [
      'a caller who sent a token',
      { user: person({ federatedTokens: { access_token: 'sent' } }) },
      { kind: 'caller', digest: digestToken('sent') },
    ],
    ['a key of a person', { user: person() }, { kind: 'apiKey' }],
    [
      'a key made for one run',
      { user: person(), apiKeyBound: true },
      { kind: 'key', keyId: 'key-1' },
    ],
  ])('names the sign-in of %s until the run is over', async (_name, identity, signIn) => {
    let seen: RunTicket | null = null;
    const ended: string[] = [];
    const url = await host((_req, res) => {
      seen = readRunTicket(getRunTicket() ?? '', secret);
      res.json({ ended: ended.length });
    });
    const over = new Promise<string>((resolve) => {
      const end = async (id: string) => {
        ended.push(id);
        resolve(id);
      };
      void web({ url, token }, undefined, { identity, end }).then(async (origin) => {
        expect(await (await post(origin, {})).json()).toEqual({ ended: 0 });
      });
    });

    const ticketId = await over;
    expect(seen).toMatchObject({ runId: 'request-1', signIn, ticketId });
    expect(ended).toHaveLength(1);
  });

  it('marks the end of a run without a sign-in, which can ask for stored credentials', async () => {
    let seen: RunTicket | null = null;
    const url = await host((_req, res) => {
      seen = readRunTicket(getRunTicket() ?? '', secret);
      res.end();
    });
    const ended = await new Promise<string>((resolve) => {
      const end = async (id: string) => resolve(id);
      void web({ url, token }, undefined, { end }).then((origin) => post(origin, {}));
    });
    expect(seen).toMatchObject({ runId: 'request-1', ticketId: ended });
    expect(seen).not.toHaveProperty('signIn');
  });

  it('leaves the end of a queued response to its record', async () => {
    let seen: RunTicket | null = null;
    const end = jest.fn(async () => undefined);
    const tickets = { end, follow: async () => {} };
    const ingress = createRunIngress({
      signingSecret: () => secret,
      readTurnSignIn,
      readGrant,
      tickets,
    });
    const run = jest.fn();
    const url = await host(run, [token], async (_req, res) => {
      seen = readRunTicket(getRunTicket() ?? '', secret);
      res.status(202).end();
    });
    ingress.configure({ url, token });
    const app = express();
    app.use(express.json(), signIn);
    const handedOver = new Promise<boolean>((resolve, reject) => {
      app.post(chatPath, (req, res) => {
        const claims = { purpose: 'responses_background' as const, responseId: 'response-1' };
        ingress
          .handOverWorker(
            req,
            res,
            { ...claims, userId: 'user-1', sourceKeyId: 'key-1' },
            { read: jest.fn() },
          )
          .then(resolve, reject);
      });
    });

    expect((await post(await listen(app), {})).status).toBe(202);
    expect(await handedOver).toBe(true);
    expect(seen).toMatchObject({
      runId: 'response-1',
      signIn: { kind: 'key', keyId: 'key-1' },
      queued: true,
      balance,
    });
    expect(end).not.toHaveBeenCalled();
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
    const ingress = createRunIngress({ signingSecret: () => secret, readTurnSignIn, readGrant });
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
      expect(
        await ingress.handOverWorker(req, res, { ...claims, ...owner }, { read: jest.fn() }),
      ).toBe(true);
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
    const gone = intercept((socket) => {
      const error = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      process.nextTick(() => socket.destroy(error));
    });
    try {
      const local = jest.fn();
      const response = await post(await web({ url: gone.url, token }, local), {});
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('1');
      expect(response.headers.get('x-should-retry')).toBeNull();
      expect(response.headers.get('x-lc-run-not-taken')).toBe('1');
      expect(await response.json()).toMatchObject({ error: { code: 'agent_host_unavailable' } });
      expect(local).not.toHaveBeenCalled();
      expect(gone.attempt).toHaveBeenCalled();
    } finally {
      gone.restore();
    }
  });

  it('says the same of a machine that is gone, whose connection never opens', async () => {
    const gone = intercept(() => {});
    try {
      const origin = await web({ url: gone.url, token });
      const response = await post(origin, {});
      expect(response.status).toBe(503);
      expect(response.headers.get('x-lc-run-not-taken')).toBe('1');
      expect(gone.attempt).toHaveBeenCalled();
    } finally {
      gone.restore();
    }
  }, 15_000);

  it('sends a run once and says that its outcome is unknown when the connection breaks', async () => {
    const run = jest.fn<void, Parameters<RequestHandler>>((req) => {
      req.socket.destroy();
    });
    const response = await post(await web({ url: await host(run), token }), {});
    expect(response.status).toBe(502);
    expect(response.headers.get('x-should-retry')).toBe('false');
    expect(response.headers.get('x-lc-run-not-taken')).toBeNull();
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
    const ingress = createRunIngress({ signingSecret: () => secret, readTurnSignIn, readGrant });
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

describe('the plugins of the two processes', () => {
  let report: jest.SpyInstance;
  beforeEach(() => {
    report = jest.spyOn(logger, 'error').mockImplementation(() => logger);
  });
  afterEach(() => {
    setPluginHookSource(undefined);
    report.mockRestore();
  });

  /** Sends runs from a web process with `theirs` to a host with `ours`, and tells how many ran. */
  async function sendRuns(
    theirs: string | undefined,
    ours: string,
    /** Whether the web process and the host require every guard. */
    [webRequires, hostRequires]: [boolean, boolean],
    path = chatPath,
  ) {
    const fingerprint = jest.fn(() => ours);
    const requiresGuards = jest.fn(() => hostRequires);
    const run = jest.fn((_req: Request, res: Response) => void res.json({ ran: true }));
    const url = await host(run);
    const origin = await web({ url, token });
    const responses: globalThis.Response[] = [];
    for (let i = 0; i < 2; i++) {
      setPluginHookSource({
        hasHooks: () => true,
        register: () => 0,
        ...(theirs !== undefined && {
          fingerprint: fingerprint.mockReturnValueOnce(theirs),
          requiresGuards: requiresGuards.mockReturnValueOnce(webRequires),
        }),
      });
      responses.push(await post(origin, { model: 'agent-1' }, {}, path));
    }
    return { ran: run.mock.calls.length, responses };
  }

  it.each<[string, string | undefined, string, [boolean, boolean]]>([
    ['are the same', 'same', 'same', [true, true]],
    ['are the same, not required', 'same', 'same', [false, false]],
    ['are unknown to an older release', undefined, 'ours', [true, true]],
  ])('%s: the run starts, and nothing is reported', async (_case, theirs, ours, required) => {
    expect((await sendRuns(theirs, ours, required)).ran).toBe(2);
    expect(report).not.toHaveBeenCalled();
  });

  it('differ: the run starts, and that is reported once', async () => {
    expect((await sendRuns('other-1', 'ours', [false, false])).ran).toBe(2);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(expect.stringContaining('DEPLOYMENT_PLUGIN_HOOKS'));
  });

  it('differ for long: that is reported again', async () => {
    const now = jest.spyOn(Date, 'now');
    try {
      await sendRuns('other-6', 'ours', [false, false]);
      now.mockReturnValue(Date.now() + 11 * 60_000);
      await sendRuns('other-6', 'ours', [false, false]);
      expect(report).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it.each<[string, string, [boolean, boolean], string]>([
    ['both processes', 'other-2', [true, true], chatPath],
    ['both processes, for a response', 'other-3', [true, true], '/api/agents/v1/responses'],
    ['only the web process', 'other-4', [true, false], chatPath],
    ['only the host', 'other-5', [false, true], chatPath],
  ])('differ and are required by %s: no run starts', async (_case, theirs, required, path) => {
    const { ran, responses } = await sendRuns(theirs, 'ours', required, path);
    expect(ran).toBe(0);
    expect(responses.map(({ status }) => status)).toEqual([503, 503]);
    expect(responses[0].headers.get('retry-after')).toBe('1');
    expect(wasNotTaken(responses[0])).toBe(true);
    expect(report).toHaveBeenCalledTimes(1);
  });
});

describe('what a host accepts', () => {
  const run = jest.fn<void, Parameters<RequestHandler>>((_req, res) => {
    res.json({});
  });
  const record = createRunHandover(
    { headers: {}, body: {}, user: { id: 'user-1' } } as unknown as RunHandoverRequest,
    {
      protocol: 'chat.completions',
      requestId: 'request-1',
      ticket: 'ticket',
      grant: packRunGrant(grant),
    },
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
      { ...record, version: 1000 },
      503,
      'unsupported_run_handover',
    ],
    [
      'a run without what is sent along',
      `Bearer ${token}`,
      { ...record, grant: undefined },
      400,
      'invalid_run_handover',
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
    const { ticket, ticketId } = mintRunTicket(claims, secret);
    expect(readRunTicket(ticket, secret)).toEqual({
      ...claims,
      ticketId,
      issuedAt: expect.any(Number),
    });
    expect(mintRunTicket(claims, secret).ticketId).not.toBe(ticketId);
    expect(readRunTicket(ticket, 'another')).toBeNull();
    expect(readRunTicket('nonsense', secret)).toBeNull();
  });

  it('carries only how a balance starts and refills', () => {
    const settings = { ...balance, reservationTtlMs: 60_000, display: 'credits' };
    const { ticket } = mintRunTicket(
      { runId: 'run-1', userId: 'user-1', balance: settings },
      secret,
    );
    expect(readRunTicket(ticket, secret)?.balance).toEqual(balance);
  });
});
