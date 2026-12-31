import express from 'express';
import { createServer } from 'node:http';
import type { AgentApiKeyListItem, IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { RunSecrets } from './context';
import { createBindingAuthority } from './binding';
import { createRunQueueRouter } from './queue';
import { createRunAsker } from './question';
import { createRunSecrets } from './secret';
import { withRunTicket } from './context';
import { mintRunTicket } from './ticket';

const token = 'service-token-'.repeat(4);
const signing = 'web-only-secret';
const owner = { userId: 'user-1', tenantId: 'tenant-1' };
const binding = { kind: 'channel_run', id: 'channel-1/run-1' } as const;
const key: AgentApiKeyListItem = {
  id: 'key-1',
  name: 'Channel response run',
  keyPrefix: 'sk-bound-',
  createdAt: new Date(),
  binding,
};
const readState = jest.fn();
const getAgentApiKeyById = jest.fn();
const authorizeBinding = jest.fn();
/** What the login of the run process gets where it asks the database itself. */
const local = jest.fn();
const authorize = createBindingAuthority(local);
let server: Server;
let secrets: RunSecrets;

const within = <T>(work: () => Promise<T>) =>
  withRunTicket(mintRunTicket({ runId: 'resp_1', ...owner, queued: true }, signing).ticket, work, {
    secrets,
  });
const ask = () =>
  within(() => authorize({ kind: 'channel_run', id: 'forged/run' }, 'key-1', owner, 'agent-1'));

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
      tickets: { read: jest.fn(), end: jest.fn(), follow: jest.fn(), claimRenewal: jest.fn() },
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
          findUser: async () => ({ tenantId: 'tenant-1', role: 'USER' }) as IUser,
          isAgentTriggerPrincipalActive: async () => true,
        },
        jobs: { getGenerationSettlementState: jest.fn() },
        responses: { readState },
      },
      bindings: { db: { getAgentApiKeyById }, authorizeBinding },
    }),
  );
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  target.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  secrets = createRunSecrets(createRunAsker(settings));
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  readState.mockReset().mockResolvedValue({ status: 'queued', updatedAt: new Date() });
  getAgentApiKeyById.mockReset().mockResolvedValue(key);
  authorizeBinding.mockReset().mockResolvedValue(true);
  local.mockReset().mockRejectedValue(new Error('not authorized on agentchannels'));
});

describe('the key of one message, checked for a run in another process', () => {
  it.each([true, false])('is what the web process says: %s', async (allowed) => {
    authorizeBinding.mockResolvedValue(allowed);
    expect(await ask()).toBe(allowed);
    expect(local).not.toHaveBeenCalled();
  });

  it('is read by the web process, for the user of the ticket', async () => {
    await ask();
    expect(getAgentApiKeyById).toHaveBeenCalledWith('key-1', 'user-1');
    expect(authorizeBinding).toHaveBeenCalledWith(binding, 'key-1', owner, 'agent-1');
  });

  it.each([
    ['is gone or somebody else’s', null],
    ['was made for no message', { ...key, binding: undefined }],
  ])('is refused where the key %s', async (_name, found) => {
    getAgentApiKeyById.mockResolvedValue(found);
    expect(await ask()).toBe(false);
    expect(authorizeBinding).not.toHaveBeenCalled();
  });

  it('is not refused for good where the web process cannot tell', async () => {
    authorizeBinding.mockRejectedValue(new Error('mongo is away'));
    await expect(ask()).rejects.toThrow();
  });

  it('is not checked for a run that ended', async () => {
    readState.mockResolvedValue({ status: 'cancelled', updatedAt: new Date(0) });
    await expect(ask()).rejects.toMatchObject({ code: 'run_ended' });
    expect(authorizeBinding).not.toHaveBeenCalled();
  });

  it('is checked right here where nothing was handed over', async () => {
    local.mockResolvedValue(true);
    expect(await authorize(binding, 'key-1', owner, 'agent-1')).toBe(true);
    expect(local).toHaveBeenCalledWith(binding, 'key-1', owner, 'agent-1');
  });
});
