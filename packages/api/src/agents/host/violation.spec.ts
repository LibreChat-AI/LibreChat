import express from 'express';
import { createServer } from 'node:http';
import { ViolationTypes } from 'librechat-data-provider';
import type { IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { Response } from 'express';
import type { RunViolationDependencies } from './violation';
import type { RunViolationReport } from './context';
import type { RunTicketClaims } from './ticket';
import { createRunViolationReport, createViolationLogger } from './violation';
import { createRunQueueRouter } from './queue';
import { createRunAsker } from './question';
import { withRunTicket } from './context';
import { mintRunTicket } from './ticket';

const token = 'service-token-'.repeat(4);
const signing = 'web-only-secret';
const type = ViolationTypes.CONCURRENT;
const run: RunTicketClaims = {
  runId: 'run-1',
  userId: 'user-1',
  tenantId: 'tenant-1',
  ip: '203.0.113.7',
};
const config = { violationLog: { maxEntries: 3 } };
const logViolation = jest.fn<Promise<void>, Parameters<RunViolationDependencies['logViolation']>>();
let server: Server;
let report: RunViolationReport;

beforeAll(async () => {
  const app = express();
  const target = { url: '', token };
  const settings = {
    tokens: [token],
    host: target,
    web: target,
    queueTimeoutMs: 1000,
    tokenTimeoutMs: 1000,
    ticketGraceMs: 1000,
    programPingMs: 15_000,
    programIdleMs: 45_000,
    chargeAwayMs: 1000,
    chargeFailedMs: 1000,
  };
  app.use(
    '/api/agents/host',
    createRunQueueRouter({
      settings: () => settings,
      service: { enqueue: jest.fn(), expediteCompletionWakeups: jest.fn(), fillPlace: jest.fn() },
      signingSecret: () => signing,
      tickets: {
        read: async () => undefined,
        end: jest.fn(),
        follow: jest.fn(),
        claimRenewal: jest.fn(),
      },
      signIn: {
        isBanned: async () => false,
        issue: jest.fn(),
        exchange: jest.fn(),
        limited: jest.fn(),
        readPerson: jest.fn(),
        getConfig: jest.fn(),
        resolveServers: jest.fn(),
        isTrusted: jest.fn(),
        env: { GRAPH_API_SCOPES: undefined },
        db: {
          findUser: jest.fn(async () => ({ tenantId: 'tenant-1', role: 'USER' }) as IUser),
          isAgentTriggerPrincipalActive: jest.fn(async () => true),
        },
        jobs: { getGenerationSettlementState: jest.fn() },
        responses: { readState: jest.fn() },
      },
      violations: { getConfig: async () => config, logViolation },
    }),
  );
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  target.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  report = createRunViolationReport(createRunAsker(settings));
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  logViolation.mockReset();
  countHere.mockClear();
});

const countHere = jest.fn(async () => undefined);
const log = createViolationLogger(countHere);
const caller = { user: { id: 'user-1' } };

/** Counts one as a run does, and says what its caller's response went through. */
async function count(details: Record<string, unknown>, kind: string = type) {
  const clearCookie = jest.fn();
  const res = { headersSent: false, clearCookie } as unknown as Response;
  await withRunTicket(
    mintRunTicket(run, signing).ticket,
    () => log(caller, res, kind, details, 2),
    { report },
  );
  return { clearCookie };
}

describe('a violation of a run', () => {
  it('counts against the user and the address the ticket names, whatever the run says', async () => {
    const details = { limit: 1, user_id: 'user-2', ip: '198.51.100.1', duration: 1 };
    await count(details);
    const [[req, , kind, told, score]] = logViolation.mock.calls;
    expect(req).toMatchObject({ user: { id: 'user-1' }, ip: '203.0.113.7', config });
    expect([kind, score]).toEqual([type, 2]);
    expect(told).toEqual({ limit: 1, user_id: 'user-2', ip: '198.51.100.1' });
  });

  it('tells the run what came of it, and signs its caller out with a ban', async () => {
    const details = { limit: 1 };
    logViolation.mockImplementationOnce(async (_req, _res, _type, told) => {
      Object.assign(told, { violation_count: 2 });
    });
    const first = await count(details);
    expect(details).toEqual({ limit: 1, violation_count: 2 });
    expect(first.clearCookie).not.toHaveBeenCalled();

    logViolation.mockImplementationOnce(async (_req, res, _type, told) => {
      res.clearCookie('refreshToken');
      Object.assign(told, { ban: true });
    });
    const second = await count(details);
    expect(details).toMatchObject({ ban: true });
    expect(second.clearCookie).toHaveBeenCalledWith('refreshToken');
  });

  it('is not written where bans are kept, and a failure does not reach the run', async () => {
    await count({}, ViolationTypes.BAN);
    await count({}, ViolationTypes.GENERAL);
    expect(logViolation).not.toHaveBeenCalled();
    logViolation.mockRejectedValueOnce(new Error('mongodb://name:password@db'));
    await expect(count({})).resolves.toBeDefined();
    expect(countHere).not.toHaveBeenCalled();
  });

  it('is counted here where one process does everything', async () => {
    const res = { headersSent: false } as Response;
    const details = { limit: 1 };
    await log(caller, res, type, details, 1);
    expect(countHere).toHaveBeenCalledWith(caller, res, type, details, 1);
    expect(logViolation).not.toHaveBeenCalled();
  });
});
