import express from 'express';
import jwt from 'jsonwebtoken';
import { createServer } from 'node:http';
import { getTenantId, getUserId } from '@librechat/data-schemas';
import type { AllMethods, AppConfig, IUser, ResponseStorage } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { PersonSignIn, RunTicketClaims } from './ticket';
import type { LimitedExchange } from '~/mcp/oauth/exchange';
import type { RunQuestionDependencies } from './question';
import type { ParsedServerConfig } from '~/mcp/types';
import type { RunSignInDependencies } from './signin';
import type { RunHostSettings } from './settings';
import type { TurnGeneration } from './context';
import { BackgroundSignInError, BackgroundSignInRequiredError } from '~/auth/background/errors';
import { createRunSignInClient, createRunSignInSwitch } from './signin';
import { nameRunTurn, withRunTicket } from './context';
import { limitExchanges } from '~/mcp/oauth/exchange';
import { digestToken, mintRunTicket } from './ticket';
import { createRunSettlementHandler } from './ledger';
import { isRefusedGrant } from '~/mcp/oauth/obo';
import { createRunQueueRouter } from './queue';
import { RunQuestionError } from './question';

const token = 'service-token-'.repeat(4);
const secret = 'web-only-secret';
const account = {
  provider: 'openid',
  openidId: 'subject',
  tenantId: 'tenant-1',
} as IUser;
const user = { ...account, id: 'user-1', idOnTheSource: null };
const claims: RunTicketClaims = {
  runId: 'run-1',
  userId: 'user-1',
  tenantId: 'tenant-1',
  signIn: { kind: 'apiKey' },
};
const callers: RunTicketClaims = {
  ...claims,
  signIn: { kind: 'caller', digest: digestToken('caller-token') },
};
const stored = { access_token: 'stored-token', id_token: 'id-token', expires_at: 1_900_000_000 };
const exchanged = { access_token: 'server-token', expires_in: 3600, scope: 'not passed on' };
const serverOf = (
  scopes: string,
  change: { headers?: Record<string, string>; source?: 'yaml' | 'user' } = {},
): ParsedServerConfig => ({
  type: 'streamable-http',
  url: 'https://mcp.example.test',
  source: 'yaml',
  obo: { scopes },
  ...change,
});

const ended = new Map<string, number | TurnGeneration>();
const exchangeHere = jest.fn<
  ReturnType<RunSignInDependencies['exchange']>,
  Parameters<RunSignInDependencies['exchange']>
>();
const deps = {
  isBanned: jest.fn(async () => false),
  issue: jest.fn<
    ReturnType<RunSignInDependencies['issue']>,
    Parameters<RunSignInDependencies['issue']>
  >(),
  exchange: exchangeHere,
  limited: limitExchanges(exchangeHere),
  db: {
    findUser: jest.fn<ReturnType<AllMethods['findUser']>, [unknown]>(),
    isAgentTriggerPrincipalActive: jest.fn<Promise<boolean>, [string]>(),
  },
  responses: {
    readState: jest.fn<
      ReturnType<ResponseStorage['readState']>,
      Parameters<ResponseStorage['readState']>
    >(),
  },
  resolveServers: jest.fn<Promise<Record<string, ParsedServerConfig>>, [string, IUser]>(),
  isTrusted: jest.fn<Promise<boolean>, []>(),
  readPerson: jest.fn<
    ReturnType<RunSignInDependencies['readPerson']>,
    Parameters<RunSignInDependencies['readPerson']>
  >(),
  getConfig: jest.fn<ReturnType<RunSignInDependencies['getConfig']>, []>(),
  jobs: {
    getGenerationSettlementState: jest.fn<
      ReturnType<RunQuestionDependencies['jobs']['getGenerationSettlementState']>,
      [string]
    >(),
  },
  env: { GRAPH_API_SCOPES: ' ' },
};
const read = jest.fn(async (id: string) => ended.get(id));
const end = jest.fn(async (id: string, at = Date.now()) => void ended.set(id, at));
const follow = jest.fn(async (id: string, turn: TurnGeneration) => void ended.set(id, turn));
const claimRenewal = jest.fn(async () => true);
const forwarding = {
  all: { headers: { 'x-id': '{{LIBRECHAT_OPENID_ID_TOKEN}}' } },
} as unknown as AppConfig['endpoints'];

let server: Server;
let settings: RunHostSettings;
let client: ReturnType<typeof createRunSignInClient>;

beforeAll(async () => {
  const app = express();
  app.use(
    '/api/agents/host',
    createRunQueueRouter({
      settings: () => settings,
      service: { enqueue: jest.fn(), expediteCompletionWakeups: jest.fn(), fillPlace: jest.fn() },
      signingSecret: () => secret,
      tickets: { read, end, follow, claimRenewal },
      signIn: deps,
    }),
  );
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const target = { url: `http://127.0.0.1:${port}`, token };
  settings = {
    tokens: [token],
    host: target,
    web: target,
    queueTimeoutMs: 1000,
    tokenTimeoutMs: 1000,
    ticketGraceMs: 1000,
    programPingMs: 15000,
    programIdleMs: 45000,
    chargeAwayMs: 1000,
    chargeFailedMs: 1000,
  };
  client = createRunSignInClient(settings);
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  jest.clearAllMocks();
  ended.clear();
  deps.issue.mockResolvedValue(stored);
  deps.exchange.mockResolvedValue(exchanged);
  deps.readPerson.mockResolvedValue(stored);
  deps.getConfig.mockResolvedValue({ endpoints: forwarding });
  deps.db.findUser.mockResolvedValue(account);
  deps.db.isAgentTriggerPrincipalActive.mockResolvedValue(true);
  deps.resolveServers.mockResolvedValue({
    s: serverOf('api://server/.default'),
    warehouse: serverOf('api://warehouse/.default'),
  });
  deps.isTrusted.mockResolvedValue(true);
});

const run = <T>(work: () => Promise<T>, of = claims) =>
  withRunTicket(mintRunTicket(of, secret).ticket, work);

describe('which run gets a token of its user', () => {
  const asked = { token: () => client.token({}), exchange: () => client.exchange({ server: 's' }) };

  it.each<[string, () => string, string]>([
    ['forged', () => mintRunTicket(claims, 'guess').ticket, 'invalid_run_ticket'],
    ['not a ticket', () => 'nonsense', 'invalid_run_ticket'],
    [
      'expired',
      () =>
        jwt.sign({ ...claims, exp: Math.floor(Date.now() / 1000) - 1 }, secret, {
          audience: 'librechat-agent-run',
          jwtid: 'ticket',
        }),
      'invalid_run_ticket',
    ],
    [
      'another kind of token under the same key',
      () => jwt.sign({ ...claims }, secret, { audience: 'other', jwtid: 'ticket' }),
      'invalid_run_ticket',
    ],
    [
      'for a run that ended too long ago',
      () => {
        const { ticket, ticketId } = mintRunTicket(claims, secret);
        ended.set(ticketId, Date.now() - 1001);
        return ticket;
      },
      'run_ended',
    ],
    [
      'for another tenant than the user is in',
      () => mintRunTicket({ ...claims, tenantId: 'tenant-2' }, secret).ticket,
      'run_user_unavailable',
    ],
  ])('is not one whose ticket is %s', async (_name, issue, code) => {
    for (const ask of Object.values(asked)) {
      const refusal = withRunTicket(issue(), async () => ask());
      await expect(refusal).rejects.toMatchObject({ code, retryable: false });
    }
    expect(deps.issue).not.toHaveBeenCalled();
    expect(deps.exchange).not.toHaveBeenCalled();
  });

  it('is not one whose user is gone or being deleted', async () => {
    deps.db.isAgentTriggerPrincipalActive.mockResolvedValueOnce(false);
    await expect(run(asked.token)).rejects.toMatchObject({ code: 'run_user_unavailable' });
    deps.db.findUser.mockResolvedValueOnce(null);
    await expect(run(asked.token)).rejects.toMatchObject({ code: 'run_user_unavailable' });
    expect(deps.issue).not.toHaveBeenCalled();
  });

  it('checks the current account ban during a run', async () => {
    await run(async () => {
      await expect(asked.token()).resolves.toEqual(stored);
      deps.isBanned.mockResolvedValueOnce(true);
      await expect(asked.token()).rejects.toMatchObject({ code: 'run_user_unavailable' });
      await expect(asked.token()).resolves.toEqual(stored);
    });
  });

  it('is asked nothing from outside a run', async () => {
    await expect(client.token({})).rejects.toMatchObject({ code: 'missing_run_ticket' });
    expect(read).not.toHaveBeenCalled();
  });

  it('is one that ended a moment ago, for the tools that outlive it', async () => {
    const { ticket, ticketId } = mintRunTicket(claims, secret);
    ended.set(ticketId, Date.now());
    await expect(withRunTicket(ticket, () => client.token({}))).resolves.toEqual(stored);
  });

  describe('of a queued response, which is answered before it has ended', () => {
    const queued: RunTicketClaims = {
      ...claims,
      signIn: { kind: 'key', keyId: 'key-1' },
      queued: true,
    };
    const ask = () => run(() => client.token({}), queued);
    const long = new Date(Date.now() - 60_000);

    it.each(['in_progress', 'requires_action', 'materializing'] as const)(
      'is one while the stored response is %s',
      async (status) => {
        deps.responses.readState.mockResolvedValue({ status, updatedAt: long });
        await expect(ask()).resolves.toEqual(stored);
        expect(deps.responses.readState.mock.calls[0]).toEqual([
          expect.objectContaining({ userId: 'user-1', tenantId: 'tenant-1' }),
          'run-1',
        ]);
        expect(read).not.toHaveBeenCalled();
      },
    );

    it.each(['completed', 'failed', 'incomplete', 'cancelled'] as const)(
      'is one for a moment after it was %s',
      async (status) => {
        deps.responses.readState.mockResolvedValue({ status, updatedAt: new Date() });
        await expect(ask()).resolves.toEqual(stored);
        deps.responses.readState.mockResolvedValue({ status, updatedAt: long });
        await expect(ask()).rejects.toMatchObject({ code: 'run_ended' });
      },
    );

    it('is not one once the response is gone', async () => {
      deps.responses.readState.mockResolvedValue(null);
      await expect(ask()).rejects.toMatchObject({ code: 'run_ended' });
    });
  });

  it('is none while nobody can tell whether the run has ended', async () => {
    read.mockRejectedValueOnce(new Error('redis password leaked'));
    const failure = await run(asked.token).catch((error: Error) => error);
    expect(failure).toBeInstanceOf(RunQuestionError);
    expect(String(failure)).not.toContain('leaked');
    expect(deps.issue).not.toHaveBeenCalled();
  });

  it('is one of a process with the service token only', async () => {
    const stranger = createRunSignInClient({
      web: { ...settings.web, token: 'x'.repeat(token.length) },
      tokenTimeoutMs: 1000,
    });
    await expect(run(() => stranger.token({}))).rejects.toBeInstanceOf(RunQuestionError);
    expect(deps.db.findUser).not.toHaveBeenCalled();
  });
});

describe('an exchange for a live artifact', () => {
  /** What the artifact tools of a run process use, where nothing may be asked of the provider. */
  const local: LimitedExchange = () => async () => {
    throw new Error('This process has no login client');
  };

  it('is not asked for again soon after a refusal, by whichever run', async () => {
    const signIn = createRunSignInSwitch();
    signIn.use(client);
    const exchange = signIn.limitedVia(local)(1);
    const publish = () =>
      run(() => exchange(account, 'stored-token', 'not read', true, undefined, 'warehouse'));

    await expect(publish()).resolves.toEqual(
      expect.objectContaining({ access_token: 'server-token' }),
    );
    expect(deps.exchange.mock.calls[0].slice(1, 3)).toEqual([
      'stored-token',
      'api://warehouse/.default',
    ]);

    const refusal = Object.assign(new Error('quotes the token'), { status: 400 });
    deps.exchange.mockClear();
    deps.exchange.mockRejectedValue(refusal);
    const refused = { retryable: false, message: expect.not.stringContaining('quotes') };
    await expect(publish()).rejects.toMatchObject(refused);
    await expect(publish()).rejects.toMatchObject(refused);
    expect(deps.exchange).toHaveBeenCalledTimes(1);

    /** A chat asks as before. */
    await expect(run(() => client.exchange({ server: 'warehouse' }))).rejects.toThrow();
    expect(deps.exchange).toHaveBeenCalledTimes(2);
  });

  it('is made here where runs execute in this process', async () => {
    const asked = jest.fn(async () => exchanged);
    const exchange = createRunSignInSwitch().limitedVia(() => asked)(60);
    await expect(exchange(account, 'a', 'b')).resolves.toEqual(exchanged);
    expect(asked).toHaveBeenCalledWith(account, 'a', 'b', true, undefined, undefined);
  });
});

describe('a chat turn, which is answered before it has ended', () => {
  const person: PersonSignIn = { session: { id: 'session-1' } };
  const turn: RunTicketClaims = { ...claims, turn: true, signIn: { kind: 'person', person } };
  const generation = { streamId: 'chat-1', createdAt: 5000 };
  const long = Date.now() - 60_000;
  const owner = { userId: 'user-1', tenantId: 'tenant-1' };
  const job = deps.jobs.getGenerationSettlementState;
  const refused = { code: 'run_ended', retryable: false };

  /** Asks with the ticket of a turn that has named its generation. */
  function ask() {
    const { ticket, ticketId } = mintRunTicket(turn, secret);
    ended.set(ticketId, generation);
    return withRunTicket(ticket, () => client.token({}));
  }

  it.each(['running', 'requires_action'] as const)(
    'gets a token while it is %s',
    async (status) => {
      job.mockResolvedValue({ ...owner, status, createdAt: 5000 });
      await expect(ask()).resolves.toEqual(stored);
      expect(job).toHaveBeenCalledWith('chat-1');
      expect(deps.readPerson).toHaveBeenCalledWith(person, user, {
        issued: undefined,
        renew: undefined,
      });
      expect(deps.issue).not.toHaveBeenCalled();
    },
  );

  it('gets one for a moment after it has ended', async () => {
    job.mockResolvedValue({
      ...owner,
      status: 'complete',
      createdAt: 5000,
      completedAt: Date.now(),
    });
    await expect(ask()).resolves.toEqual(stored);
  });

  it('uses the time of an earlier stop', async () => {
    job.mockResolvedValue({ ...owner, status: 'aborted', createdAt: 5000, completedAt: long });
    await expect(ask()).rejects.toMatchObject(refused);
  });

  it('gets none while the next turn of its chat runs', async () => {
    job.mockResolvedValue({ ...owner, status: 'running', createdAt: long });
    await expect(ask()).rejects.toMatchObject(refused);
  });

  it('keeps one grace period after cleanup', async () => {
    const { ticket, ticketId } = mintRunTicket(turn, secret);
    ended.set(ticketId, generation);
    job.mockResolvedValue(undefined);
    const request = () => withRunTicket(ticket, () => client.token({}));
    await expect(request()).resolves.toEqual(stored);
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);
    try {
      await expect(request()).rejects.toMatchObject(refused);
      await expect(ask()).rejects.toMatchObject(refused);
    } finally {
      now.mockRestore();
    }
  });

  it('counts grace from the start of the next message', async () => {
    job.mockResolvedValue({ ...owner, status: 'running', createdAt: Date.now() });
    await expect(ask()).resolves.toEqual(stored);
  });

  it('keeps earlier work on the same generation through an approval', async () => {
    job.mockResolvedValue({ ...owner, status: 'running', createdAt: 5000, runTicketId: 'resumed' });
    await expect(ask()).resolves.toEqual(stored);
  });

  it('uses the recorded end for earlier work after the resumed job is removed', async () => {
    const host = {
      ...settings,
      url: settings.host.url,
      webUrl: settings.web.url,
      tokenFile: 'local',
      startWithinMinutes: 0,
    };
    const record = createRunSettlementHandler({ endpoints: { agents: { host } } }, { end });
    record?.(generation.streamId, generation.createdAt, long);
    job.mockResolvedValue(undefined);
    await expect(ask()).rejects.toMatchObject(refused);
  });

  it('recognizes the first reply of a job started before handover IDs were recorded', async () => {
    job.mockResolvedValue({ ...owner, status: 'running', createdAt: 5000 });
    await expect(
      run(() => {
        nameRunTurn(generation);
        return client.token({});
      }, turn),
    ).resolves.toEqual(stored);
  });

  it.each([
    { userId: 'other' },
    { tenantId: 'other' },
    { createdAt: 5001 },
    { runTicketId: 'other' },
  ])('checks the first named generation against the job with %o', async (change) => {
    const { ticket, ticketId } = mintRunTicket(turn, secret);
    job.mockResolvedValue({
      ...owner,
      status: 'running',
      createdAt: 5000,
      runTicketId: ticketId,
      ...change,
    });
    await expect(
      withRunTicket(ticket, () => {
        nameRunTurn(generation);
        return client.token({});
      }),
    ).rejects.toMatchObject(refused);
    expect(ended.get(ticketId)).toBeUndefined();
  });

  it('names its generation itself when its answer did not reach the web process', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() - 11 * 60_000);
    const { ticket, ticketId } = mintRunTicket(turn, secret);
    now.mockRestore();
    job.mockResolvedValue({ ...owner, status: 'running', createdAt: 5000, runTicketId: ticketId });
    const asked = (named: typeof generation) =>
      withRunTicket(ticket, () => {
        nameRunTurn(named);
        return client.token({});
      });
    await expect(asked(generation)).resolves.toEqual(stored);
    expect(follow).toHaveBeenCalledWith(ticketId, generation);

    /** The first one stays: a ticket does not move on to a later turn. */
    job.mockResolvedValue({ ...owner, status: 'running', createdAt: long });
    await expect(asked({ ...generation, createdAt: long })).rejects.toMatchObject(refused);
    expect(follow).toHaveBeenCalledTimes(1);
  });

  it('gets one before it names a generation, but not for long', async () => {
    await expect(run(() => client.token({}), turn)).resolves.toEqual(stored);
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() - 11 * 60_000);
    const { ticket } = mintRunTicket(turn, secret);
    now.mockRestore();
    await expect(withRunTicket(ticket, () => client.token({}))).rejects.toMatchObject(refused);
    expect(job).not.toHaveBeenCalled();
  });
});

describe('the token of a stored sign-in', () => {
  it('comes from the sign-in the ticket names, for its user and tenant', async () => {
    const seen: Array<string | undefined> = [];
    deps.issue.mockImplementation(async () => {
      seen.push(getUserId(), getTenantId());
      return stored;
    });
    const of: RunTicketClaims = { ...claims, signIn: { kind: 'key', keyId: 'key-1' } };
    const answer = await run(() => client.token({ issued: 'old', renew: true }), of);

    expect(answer).toEqual(stored);
    expect(seen).toEqual(['user-1', 'tenant-1']);
    expect(deps.issue).toHaveBeenCalledWith({ kind: 'key', keyId: 'key-1' }, user, {
      issued: 'old',
      renew: true,
    });
  });

  it('is none for a run that carries none', async () => {
    deps.issue.mockResolvedValue(null);
    expect(await run(() => client.token({}))).toBeNull();
    expect(await run(() => client.token({}), callers)).toBeNull();
    expect(
      await run(() => client.token({}), { runId: 'run-1', userId: 'user-1' }).catch(
        (e: Error) => e,
      ),
    ).toMatchObject({ code: 'run_user_unavailable' });
    expect(deps.issue).toHaveBeenCalledTimes(1);
  });

  it('is renewed early only when that was not just done', async () => {
    claimRenewal.mockResolvedValueOnce(false);
    await run(() => client.token({ issued: 'old', renew: true }));
    expect(claimRenewal).toHaveBeenCalledWith('user-1');
    expect(deps.issue.mock.calls[0][2]).toEqual({ issued: 'old', renew: false });
    await run(() => client.token({ issued: 'old' }));
    expect(claimRenewal).toHaveBeenCalledTimes(1);
  });

  it('is renewed once for the calls of a run that were refused together', async () => {
    claimRenewal.mockResolvedValueOnce(true).mockResolvedValue(false);
    deps.issue.mockImplementation(async (_signIn, _user, { renew }) => {
      if (!renew) return stored;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { ...stored, access_token: 'renewed-token' };
    });
    await run(async () => {
      const source = client.source();
      await expect(source()).resolves.toEqual(stored);
      const stop = new AbortController();
      const stopped = source({ forceRefresh: true, signal: stop.signal });
      const others = [source({ forceRefresh: true }), source({ forceRefresh: true })];
      stop.abort(new Error('stopped'));
      await expect(stopped).rejects.toThrow('stopped');
      for (const tokens of await Promise.all(others)) {
        expect(tokens?.access_token).toBe('renewed-token');
      }
      expect(claimRenewal).toHaveBeenCalledTimes(1);
      await source({ forceRefresh: true });
      expect(claimRenewal).toHaveBeenCalledTimes(2);
    });
  });

  it('is asked for with the one the run got last', async () => {
    claimRenewal.mockResolvedValueOnce(true);
    deps.issue.mockImplementation(async (_signIn, _user, { renew }) =>
      renew ? { ...stored, access_token: 'renewed-token' } : stored,
    );
    await run(async () => {
      const source = client.source();
      await source();
      await source({ forceRefresh: true });
      await source();
    });
    expect(deps.issue.mock.calls.map(([, , { issued }]) => issued)).toEqual([
      undefined,
      'stored-token',
      'renewed-token',
    ]);
  });

  it('keeps a renewed token ahead of an earlier read and shares an in-flight renewal with ordinary reads', async () => {
    claimRenewal.mockResolvedValueOnce(true);
    let releaseEarlyRead!: () => void;
    const earlyReadGate = new Promise<void>((resolve) => {
      releaseEarlyRead = resolve;
    });
    let earlyReadStarted!: () => void;
    const earlyReadStartedGate = new Promise<void>((resolve) => {
      earlyReadStarted = resolve;
    });
    let releaseRenewal!: () => void;
    const renewalGate = new Promise<void>((resolve) => {
      releaseRenewal = resolve;
    });
    let renewalStarted!: () => void;
    const renewalStartedGate = new Promise<void>((resolve) => {
      renewalStarted = resolve;
    });

    let nonRenewCalls = 0;
    deps.issue.mockImplementation(async (_signIn, _user, { renew }) => {
      if (renew) {
        renewalStarted();
        await renewalGate;
        return { ...stored, access_token: 'renewed-token' };
      }
      nonRenewCalls += 1;
      if (nonRenewCalls === 1) {
        earlyReadStarted();
        await earlyReadGate;
        return stored;
      }
      return { ...stored, access_token: 'renewed-token' };
    });

    await run(async () => {
      const source = client.source();
      const earlyRead = source();
      await earlyReadStartedGate;

      const renewal = source({ forceRefresh: true });
      await renewalStartedGate;

      // An ordinary read arriving while renewal is in flight joins that renewal.
      const joinedRead = source();
      releaseRenewal();
      await expect(renewal).resolves.toMatchObject({ access_token: 'renewed-token' });
      await expect(joinedRead).resolves.toMatchObject({ access_token: 'renewed-token' });

      // The earlier slow read finishes later with the old token and must not roll `issued` back.
      releaseEarlyRead();
      await expect(earlyRead).resolves.toMatchObject({ access_token: 'stored-token' });

      await source();
    });

    expect(deps.issue).toHaveBeenCalledTimes(3);
    expect(deps.issue.mock.calls[2][2]).toEqual({ issued: 'renewed-token', renew: undefined });
  });

  it('falls back to a plain read when a renewal in flight fails, while keeping forced callers failing and abort isolated', async () => {
    claimRenewal.mockResolvedValueOnce(true);
    let releaseRenewal!: () => void;
    const renewalGate = new Promise<void>((resolve) => {
      releaseRenewal = resolve;
    });
    let renewalStarted!: () => void;
    const renewalStartedGate = new Promise<void>((resolve) => {
      renewalStarted = resolve;
    });

    deps.issue.mockImplementation(async (_signIn, _user, { renew }) => {
      if (renew) {
        renewalStarted();
        await renewalGate;
        throw new BackgroundSignInRequiredError('expired');
      }
      return stored;
    });

    await run(async () => {
      const source = client.source();
      const forcedOne = source({ forceRefresh: true });
      const forcedTwo = source({ forceRefresh: true });
      await renewalStartedGate;

      const stop = new AbortController();
      const stoppedOrdinary = source({ signal: stop.signal });
      const waitingOrdinary = source();

      stop.abort(new Error('stopped'));
      await expect(stoppedOrdinary).rejects.toThrow('stopped');

      releaseRenewal();
      await expect(forcedOne).rejects.toBeInstanceOf(BackgroundSignInRequiredError);
      await expect(forcedTwo).rejects.toBeInstanceOf(BackgroundSignInRequiredError);
      await expect(waitingOrdinary).resolves.toEqual(stored);
    });

    expect(deps.issue).toHaveBeenCalledTimes(2);
    expect(deps.issue.mock.calls[0][2]).toEqual({ issued: undefined, renew: true });
    expect(deps.issue.mock.calls[1][2]).toEqual({ issued: undefined, renew: undefined });
  });

  it('comes with the ID token only where something is sent it', async () => {
    const { id_token: _id, ...rest } = stored;
    deps.getConfig.mockResolvedValue({ endpoints: undefined });
    expect(await run(() => client.token({}))).toEqual(rest);
    const headers = { 'x-id': '{{LIBRECHAT_OPENID_ID_TOKEN}}' };
    deps.resolveServers.mockResolvedValue({ s: serverOf('', { headers, source: 'user' }) });
    expect(await run(() => client.token({}))).toEqual(rest);
    deps.resolveServers.mockResolvedValue({ s: serverOf('', { headers }) });
    expect(await run(() => client.token({}))).toEqual(stored);
  });

  it('passes on why the user has to sign in again', async () => {
    deps.issue.mockRejectedValue(new BackgroundSignInRequiredError('expired'));
    const failure = await run(() => client.token({})).catch((error: Error) => error);
    expect(failure).toBeInstanceOf(BackgroundSignInRequiredError);
    expect(failure).toMatchObject({ reason: 'expired' });
  });

  it('is asked for again after an outage, and says nothing of what the provider wrote', async () => {
    deps.issue.mockRejectedValueOnce(new BackgroundSignInError('unavailable'));
    await expect(run(() => client.token({}))).rejects.toMatchObject({ retryable: true });
    deps.issue.mockRejectedValue(Object.assign(new Error('secret text'), { statusCode: 503 }));
    const failure = await run(() => client.token({})).catch((error: Error) => error);
    expect(failure).toMatchObject({ code: 'token_unavailable', retryable: true });
    expect(String(failure)).not.toContain('secret text');
  });

  it('counts a web process that does not answer as an outage', async () => {
    const gone = createRunSignInClient({
      web: { url: 'http://127.0.0.1:1', token },
      tokenTimeoutMs: 1000,
    });
    await expect(run(() => gone.token({}))).rejects.toMatchObject({
      code: 'unavailable',
      retryable: true,
    });
  });

  it('stops waiting when the run is stopped', async () => {
    deps.issue.mockImplementation(() => new Promise(() => undefined));
    const stop = new AbortController();
    const waiting = run(() => client.token({ signal: stop.signal }));
    stop.abort(new Error('stopped'));
    await expect(waiting).rejects.toThrow('stopped');
  });
});

describe('a token exchanged for an MCP server', () => {
  it('has the scopes of the server settings and the token of the stored sign-in', async () => {
    const answer = await run(() =>
      client.exchange({ server: 'warehouse', assertion: 'made-up', fresh: true }),
    );
    expect(answer).toEqual({ access_token: 'server-token', expires_in: 3600 });
    expect(deps.resolveServers).toHaveBeenCalledWith('user-1', user);
    expect(deps.exchange).toHaveBeenCalledWith(
      user,
      'stored-token',
      'api://warehouse/.default',
      false,
      expect.objectContaining({ appUserId: 'user-1', tenantId: 'tenant-1' }),
      'warehouse',
    );
  });

  it('is refused with the code that has the run renew the sign-in, and no more', async () => {
    const answer = { error: 'invalid_grant', status: 400 };
    deps.exchange.mockRejectedValueOnce(Object.assign(new Error('quotes the token'), answer));
    const failure = await run(() => client.exchange({ server: 's' })).catch((error) => error);
    expect(isRefusedGrant(failure)).toBe(true);
    expect(failure).toMatchObject({ code: 'invalid_grant', retryable: false });
    expect(String(failure)).not.toContain('quotes');

    const step = { error: 'interaction_required', status: 400 };
    deps.exchange.mockRejectedValueOnce(Object.assign(new Error('quotes'), step));
    await expect(run(() => client.exchange({ server: 's' }))).rejects.toMatchObject({
      code: 'interaction_required',
      retryable: false,
    });

    deps.exchange.mockRejectedValueOnce(Object.assign(new Error('no'), { error: 'invalid_scope' }));
    const other = await run(() => client.exchange({ server: 's' })).catch((error) => error);
    expect(isRefusedGrant(other)).toBe(false);
  });

  it('comes from the token the caller sent, and from no other', async () => {
    await run(() => client.exchange({ server: 's', assertion: 'caller-token' }), callers);
    expect(deps.exchange.mock.calls[0][1]).toBe('caller-token');

    const other = run(() => client.exchange({ server: 's', assertion: 'another' }), callers);
    await expect(other).rejects.toMatchObject({ code: 'no_sign_in' });
    expect(deps.exchange).toHaveBeenCalledTimes(1);
    expect(deps.issue).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ['the user cannot reach', () => deps.resolveServers.mockResolvedValue({})],
    [
      'has no exchange',
      () => deps.resolveServers.mockResolvedValue({ s: { ...serverOf(''), obo: undefined } }),
    ],
    ['is not trusted with one', () => deps.isTrusted.mockResolvedValue(false)],
  ])('is none for a server that %s', async (_name, change) => {
    change();
    await expect(run(() => client.exchange({ server: 's' }))).rejects.toMatchObject({
      code: 'exchange_not_configured',
    });
    expect(deps.exchange).not.toHaveBeenCalled();
  });

  it('has the deployment scopes for Microsoft Graph', async () => {
    await run(() => client.exchange({}));
    expect(deps.exchange.mock.calls[0][2]).toBe('https://graph.microsoft.com/.default');
    expect(deps.resolveServers).not.toHaveBeenCalled();
  });
});

describe('the switch between the two processes', () => {
  it('exchanges here until a client is set, then asks the web process', async () => {
    const local = jest.fn(async () => ({ access_token: 'local' }));
    const remote = {
      token: jest.fn(),
      source: jest.fn(),
      exchange: jest.fn(async () => ({ access_token: 'web' })),
    };
    const signIn = createRunSignInSwitch();
    const exchange = signIn.exchangeVia(local);

    expect(await exchange(account, 'token', 'scopes')).toEqual({ access_token: 'local' });
    expect(local).toHaveBeenCalledWith(account, 'token', 'scopes', true, undefined, undefined);
    signIn.use(remote);
    expect(await exchange(account, 'token', 'scopes', false, undefined, 's')).toEqual({
      access_token: 'web',
    });
    expect(remote.exchange).toHaveBeenCalledWith({ assertion: 'token', server: 's', fresh: true });
    expect(local).toHaveBeenCalledTimes(1);
  });
});
