import express from 'express';
import { createServer } from 'node:http';
import type { IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { PlaceFreedListener } from '~/middleware/concurrency';
import type { RunHostSettings } from './settings';
import type { RunHostTarget } from './client';
import {
  AgentTriggerServiceUnavailableError,
  createAgentTriggerService,
} from '../triggers/service';
import { getRecoveryTicket, withRunRecovery, withRunTicket } from './context';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { createRunQueueClient, createRunQueueRouter } from './queue';
import { createAgentTriggerEnvelope } from '../triggers/envelope';
import { mintRunTicket, RUN_TICKET_LIFETIME_MS } from './ticket';

const token = 'service-token-'.repeat(4);
const secret = 'web-only-secret';
const user = '507f1f77bcf86cd799439011';
const availableAt = new Date('2026-12-23T12:00:00.000Z');
const producerLeaseUntil = new Date('2026-12-23T12:05:00.000Z');

const envelope = createAgentTriggerEnvelope({
  mode: 'fire',
  requestId: 'request-1',
  deliveryId: 'delivery-1',
  receivedAt: 20,
  principal: { id: user, tenantId: 'tenant-1' },
  target: { agentId: 'agent-1' },
  event: {
    id: 'event-1',
    type: 'resource.ready',
    occurredAt: 10,
    source: { id: 'source-1', type: 'internal' },
    payload: { 'file.name': 'kept' },
  },
  input: 'Handle it.',
});
const receipt = {
  id: 'row-1',
  deliveryKey: 'key-1',
  status: 'pending' as const,
  availableAt,
  replayed: false,
};

const read = jest.fn<Promise<number | undefined>, [string]>();
const findUser = jest.fn<Promise<IUser | null>, []>();
const isActive = jest.fn(async () => true);
const isBanned = jest.fn(async () => false);
const enqueue = jest.fn();
const expediteCompletionWakeups = jest.fn();
const fillPlace = jest.fn();
let server: Server;
let client: ReturnType<typeof createRunQueueClient>;
let target: RunHostTarget;
let configured: RunHostSettings | undefined;

beforeAll(async () => {
  const app = express();
  app.use(
    '/api/agents/host',
    createRunQueueRouter({
      settings: () => configured,
      service: { enqueue, expediteCompletionWakeups, fillPlace },
      signingSecret: () => secret,
      tickets: { read, end: jest.fn(), follow: jest.fn(), claimRenewal: jest.fn() },
      signIn: {
        isBanned,
        issue: jest.fn(),
        exchange: jest.fn(),
        limited: jest.fn(),
        readPerson: jest.fn(),
        getConfig: jest.fn(),
        resolveServers: jest.fn(),
        isTrusted: jest.fn(),
        env: { GRAPH_API_SCOPES: undefined },
        db: { findUser, isAgentTriggerPrincipalActive: isActive },
        jobs: { getGenerationSettlementState: jest.fn() },
        responses: { readState: jest.fn() },
      },
    }),
  );
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  target = { url: `http://127.0.0.1:${port}`, token };
  client = createRunQueueClient({ web: target, queueTimeoutMs: 5000 });
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  jest.clearAllMocks();
  enqueue.mockResolvedValue(receipt);
  findUser.mockResolvedValue({ tenantId: 'tenant-1' } as IUser);
});

const ticket = (claims = { runId: 'run-1', userId: user, tenantId: 'tenant-1' }) =>
  mintRunTicket(claims, secret).ticket;

describe('work a run queues from another process', () => {
  it('is not taken while runs execute in the web process', async () => {
    await expect(client.wake({ deliveryKeys: ['key-1'] })).rejects.toThrow('404');
    configured = {
      tokens: [token],
      host: target,
      web: target,
      queueTimeoutMs: 5000,
      tokenTimeoutMs: 5000,
      ticketGraceMs: 1000,
      programPingMs: 15000,
      programIdleMs: 45000,
      chargeAwayMs: 1000,
      chargeFailedMs: 1000,
    };
    await client.wake({ deliveryKeys: ['key-1'] });
    expect(expediteCompletionWakeups).toHaveBeenCalledTimes(1);
  });

  it('is not taken from someone without the service token', async () => {
    const stranger = createRunQueueClient({
      web: { ...target, token: 'x'.repeat(token.length) },
      queueTimeoutMs: 5000,
    });
    await expect(stranger.wake({ deliveryKeys: ['key-1'] })).rejects.toThrow('401');
    await expect(withRunTicket(ticket(), () => stranger.enqueue(envelope))).rejects.toThrow('401');
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('reaches the queue unchanged, dates included, and answers with its receipt', async () => {
    const options = { orderingKey: 'lane', availableAt, producerLeaseUntil };
    const answer = await withRunTicket(ticket(), () => client.enqueue(envelope, options));
    expect(answer).toEqual(receipt);
    expect(enqueue).toHaveBeenCalledWith(envelope, options);
  });

  it.each([
    ['inactive account', () => isActive.mockResolvedValueOnce(false)],
    ['missing account', () => findUser.mockResolvedValueOnce(null)],
    ['account ban', () => isBanned.mockResolvedValueOnce(true)],
  ])('declines work for this state (%s)', async (_name, prepare) => {
    prepare();
    await expect(withRunTicket(ticket(), () => client.enqueue(envelope))).rejects.toThrow('403');
  });

  it.each([
    ['after a restart', 'restart'],
    ['during a handover from an earlier release', 'legacy'],
    ['during a later turn after the first handover expires', 'later'],
  ] as const)('schedules a parked steer %s', async (_name, phase) => {
    const clock = jest.spyOn(Date, 'now');
    if (phase === 'later') clock.mockReturnValue(Date.now() - RUN_TICKET_LIFETIME_MS);
    const { ticketId } = mintRunTicket(
      { runId: 'chat', userId: user, tenantId: 'tenant-1', turn: phase !== 'legacy' || undefined },
      secret,
    );
    clock.mockRestore();
    const jobs = new GenerationJobManagerClass();
    let delivery: string | undefined;
    jobs.setInterruptedGenerationHandler(async () => {
      delivery = (await client.enqueue(envelope)).deliveryKey;
    });
    await jobs.createJob('chat', user, 'chat', { initialMetadata: { runTicketId: ticketId } });
    if (phase === 'restart') await jobs.destroy();
    else await withRunTicket(ticket(), () => jobs.destroy());
    expect(delivery).toBe(receipt.deliveryKey);
  });

  it('finishes interrupted work with a ticket of the person it belongs to', () => {
    const owner = { userId: user, tenantId: 'tenant-1' };
    const { ticketId } = mintRunTicket({ runId: 'chat', ...owner, turn: true }, secret);
    const used = (current: string) =>
      withRunTicket(current, () => withRunRecovery(ticketId, getRecoveryTicket));

    const later = ticket({ runId: 'later', ...owner });
    expect(used(later)).toBe(later);
    expect(used(ticket({ runId: 'later', ...owner, userId: 'other' }))).toBe(ticketId);
    expect(used(ticket({ runId: 'later', ...owner, tenantId: 'tenant-2' }))).toBe(ticketId);
  });

  it('queues a terminal action for the job’s active owner on a later pass', async () => {
    const { ticketId } = mintRunTicket(
      { runId: 'chat', userId: user, tenantId: 'tenant-1', turn: true },
      secret,
    );
    const jobs = new GenerationJobManagerClass();
    try {
      const job = await jobs.createJob('chat', user, 'chat', {
        initialMetadata: { runTicketId: ticketId, agentEventDeliveryKey: 'delivery-1' },
      });
      await jobs.getJobStore().transitionStatus('chat', {
        from: 'running',
        to: 'complete',
        expectCreatedAt: job.createdAt,
        patch: { providerDrained: true, terminalHostActionPending: true, completedAt: Date.now() },
      });
      jobs.setTerminalHostActionHandler(async () => {
        await client.enqueue(envelope);
      });
      const retry = () => jobs.retryTerminalHostAction('chat', job.createdAt);
      isActive.mockResolvedValue(false);
      expect(await retry()).toBe(false);
      isActive.mockResolvedValue(true);
      expect(await retry()).toBe(true);
      expect(await retry()).toBe(false);
    } finally {
      await jobs.destroy();
    }
  });

  it('queues a detached completion after the original run’s grace period', async () => {
    read.mockResolvedValueOnce(Date.now() - 2000);
    await expect(withRunTicket(ticket(), () => client.enqueue(envelope))).resolves.toEqual(receipt);
  });

  it('is refused without a run', async () => {
    await expect(client.enqueue(envelope)).rejects.toThrow('Only a run');
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([
    ['another user', () => ticket({ runId: 'run-1', userId: 'other', tenantId: 'tenant-1' })],
    ['another tenant', () => ticket({ runId: 'run-1', userId: user, tenantId: 'tenant-2' })],
    ['a forged ticket', () => mintRunTicket({ runId: 'run-1', userId: user }, 'guess').ticket],
  ])('is refused for %s', async (_name, issue) => {
    await expect(withRunTicket(issue(), () => client.enqueue(envelope))).rejects.toThrow('403');
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('can be tried again later when the queue is not ready', async () => {
    enqueue.mockRejectedValue(new AgentTriggerServiceUnavailableError('not ready'));
    await expect(withRunTicket(ticket(), () => client.enqueue(envelope))).rejects.toBeInstanceOf(
      AgentTriggerServiceUnavailableError,
    );
  });
});

describe('a trigger service in a process that only executes runs', () => {
  it('is ready without a queue of its own and passes work and wake-ups on', async () => {
    let settled: (event: { userId: string; conversationId: string }) => void = () => {};
    let freed: PlaceFreedListener = () => {};
    const service = createAgentTriggerService({
      subscribeGenerationSettled: (listener) => {
        settled = listener;
        return () => {};
      },
      subscribePlaceFreed: (listener) => {
        freed = listener;
        return () => {};
      },
    });
    expect(service.isReady()).toBe(false);
    await service.initialize({ producer: client });
    expect(service.isReady()).toBe(true);

    await withRunTicket(ticket(), () => service.enqueue(envelope));
    expect(enqueue).toHaveBeenCalledTimes(1);

    service.expediteCompletionWakeups({ deliveryKeys: ['key-1'] });
    settled({ userId: user, conversationId: 'conversation-1' });
    freed(user);
    freed(user, async () => true);
    const { calls } = expediteCompletionWakeups.mock;
    const places = fillPlace.mock.calls;
    const end = Date.now() + 5000;
    while (calls.length + places.length < 4 && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(calls).toEqual(
      expect.arrayContaining([
        [{ deliveryKeys: ['key-1'] }],
        [{ user, conversationId: 'conversation-1', settled: true }],
      ]),
    );
    expect(places).toHaveLength(2);
    expect(places).toEqual(
      expect.arrayContaining([[{ placeOf: user, open: false }], [{ placeOf: user, open: true }]]),
    );
  });
});
