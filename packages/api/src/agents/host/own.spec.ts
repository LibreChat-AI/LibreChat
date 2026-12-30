import express from 'express';
import { createServer } from 'node:http';
import { AccessRoleIds, PrincipalType, ResourceType } from 'librechat-data-provider';
import type { IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { RunTicketClaims } from './ticket';
import type { RunSecrets } from './context';
import { createRunQueueRouter } from './queue';
import { createRunAsker } from './question';
import { createRunSecrets } from './secret';
import { withRunTicket } from './context';
import { mintRunTicket } from './ticket';
import { grantOwner } from './own';

const token = 'service-token-'.repeat(4);
const signing = 'web-only-secret';
const run: RunTicketClaims = { runId: 'run-1', userId: 'user-1', tenantId: 'tenant-1' };
const id = '64b7f0c2a1d3e4f5a6b7c8d9';
const db = {
  getAgent: jest.fn(),
  getSkillById: jest.fn(),
  getArtifactByObjectId: jest.fn(),
  findEntriesByResource: jest.fn(),
};
const reads = {
  [ResourceType.AGENT]: db.getAgent,
  [ResourceType.SKILL]: db.getSkillById,
  [ResourceType.ARTIFACT]: db.getArtifactByObjectId,
} as const;
const grantPermission = jest.fn();
const adopt = jest.fn();
/** The run's own database login may not grant anything. */
const denied = jest.fn(async () => {
  throw new Error('not authorized');
});
let server: Server;
let secrets: RunSecrets;
const own: RunSecrets['own'] = (question) => secrets.own(question);

const within = <T>(work: () => Promise<T>) =>
  withRunTicket(mintRunTicket(run, signing).ticket, work, { secrets });
const granted = (resourceType: ResourceType, accessRoleId: AccessRoleIds) => ({
  principalType: PrincipalType.USER,
  principalId: 'user-1',
  resourceType,
  resourceId: id,
  accessRoleId,
  grantedBy: 'user-1',
});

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
          findUser: async () => ({ tenantId: 'tenant-1', role: 'USER' }) as IUser,
          isAgentTriggerPrincipalActive: async () => true,
        },
        jobs: { getGenerationSettlementState: jest.fn() },
        responses: { readState: jest.fn() },
      },
      owners: { db, grantPermission, adopt },
    }),
  );
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  target.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  secrets = createRunSecrets(createRunAsker(settings));
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  for (const read of Object.values(reads)) read.mockReset().mockResolvedValue({ author: 'user-1' });
  db.findEntriesByResource.mockReset().mockResolvedValue([]);
  grantPermission.mockReset();
  denied.mockClear();
  adopt.mockReset();
});

const made = [
  [
    ResourceType.AGENT,
    [
      granted(ResourceType.AGENT, AccessRoleIds.AGENT_OWNER),
      granted(ResourceType.REMOTE_AGENT, AccessRoleIds.REMOTE_AGENT_OWNER),
    ],
  ],
  [ResourceType.SKILL, [granted(ResourceType.SKILL, AccessRoleIds.SKILL_OWNER)]],
  [ResourceType.ARTIFACT, [granted(ResourceType.ARTIFACT, AccessRoleIds.ARTIFACT_OWNER)]],
] as const;

describe.each(made)('a new %s', (type, grants) => {
  it('gets its owner from the web process when a run made it', async () => {
    await within(() => grantOwner(denied, { type, id, userId: 'user-2' }));
    expect(denied).not.toHaveBeenCalled();
    expect(grantPermission.mock.calls.map(([grant]) => grant)).toEqual(grants);
  });

  it('gets the same owner where nothing is asked', async () => {
    await grantOwner(grantPermission, { type, id, userId: 'user-1' });
    expect(grantPermission.mock.calls.map(([grant]) => grant)).toEqual(grants);
  });

  it.each([
    ['that somebody else made', { author: 'user-2' }],
    ['without an author', {}],
    ['that is gone', null],
  ])('is refused for one %s', async (_name, row) => {
    reads[type].mockResolvedValue(row);
    await expect(within(() => own({ type, id }))).rejects.toMatchObject({
      code: 'owner_not_allowed',
    });
    expect(grantPermission).not.toHaveBeenCalled();
  });

  it('stays as it was shared', async () => {
    db.findEntriesByResource.mockResolvedValue([{ principalId: 'user-2' }]);
    await within(() => own({ type, id }));
    expect(grantPermission).not.toHaveBeenCalled();
  });

  it('fails as the grant does', async () => {
    grantPermission.mockRejectedValue(new Error('mongo is away'));
    await expect(within(() => own({ type, id }))).rejects.toThrow();
  });
});

describe('what a run names', () => {
  it('is a connection that the web process adopts by its own record', async () => {
    await within(() => own({ type: ResourceType.EVENT_CONNECTION, id }));
    expect(adopt).toHaveBeenCalledWith({ resourceId: id });
    expect(grantPermission).not.toHaveBeenCalled();
  });

  it('is nothing without a ticket, and no id that is none', async () => {
    await expect(own({ type: ResourceType.AGENT, id })).rejects.toThrow();
    await expect(within(() => own({ type: ResourceType.AGENT, id: 'agent_1' }))).rejects.toThrow();
    expect(db.getAgent).not.toHaveBeenCalled();
  });
});
