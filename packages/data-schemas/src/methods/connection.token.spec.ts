import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { Connection } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { createConnections as CreateConnections, Connections } from './connection';
import type { ConnectionRecord } from '~/models/connection';
import type * as Tenancy from '~/config/tenantContext';

// The store's encryption reads its key when the module loads, so both are set before it does.
process.env.CREDS_KEY = 'c'.repeat(64);
process.env.CREDS_IV = 'd'.repeat(32);

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const DB_SETUP_TIMEOUT_MS = 60_000;
const TOKEN = 'github_pat_example_token';
const SECRET = 'a-webhook-secret-of-some-length';

let server: MongoMemoryServer;
let Row: Model<ConnectionRecord>;
let connections: Connections;
let createConnections: typeof CreateConnections;
let tenancy: typeof Tenancy;

const as = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
  tenancy.tenantStorage.run({ tenantId }, fn);

const added = (tenantId = 'tenant-a'): Promise<Connection> =>
  as(tenantId, () =>
    connections.token({
      account: { id: '42', name: 'octocat' },
      token: TOKEN,
      secret: SECRET,
      createdBy: 'user-1',
    }),
  );

beforeAll(async () => {
  tenancy = await import('~/config/tenantContext');
  ({ createConnections } = await import('./connection'));
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  if (mongoose.models.AgentEventConnection) mongoose.deleteModel('AgentEventConnection');
  connections = createConnections(mongoose);
  Row = mongoose.models.AgentEventConnection as Model<ConnectionRecord>;
  await Row.collection.deleteMany({});
});

describe('a GitHub token connection', () => {
  it('is a GitHub connection of its own kind, addressed by its id, whose token and secret are sealed', async () => {
    const connection = await added();
    expect(connection).toMatchObject({
      provider: 'github',
      kind: 'github_token',
      installation: connection.id,
      account: { id: '42', name: 'octocat' },
      status: 'active',
      tenantId: 'tenant-a',
    });
    const raw = await Row.collection.findOne({ id: connection.id });
    expect(JSON.stringify(raw)).not.toContain(TOKEN);
    expect(JSON.stringify(raw)).not.toContain(SECRET);
    // An ordinary read carries neither.
    const listed = await as('tenant-a', () => connections.list());
    expect(JSON.stringify(listed)).not.toContain(TOKEN);
  });

  it('hands its token, secret and webhooks only to a trusted read, whichever tenant holds it', async () => {
    const connection = await added();
    await expect(connections.held(connection.id)).resolves.toEqual({
      connection: expect.objectContaining({ id: connection.id }),
      token: TOKEN,
      secret: SECRET,
      hooks: [],
      revision: 0,
    });
    await expect(connections.secrets(connection.id)).resolves.toEqual({
      connection: expect.objectContaining({ id: connection.id, kind: 'github_token' }),
      secrets: [SECRET],
    });
    await expect(connections.held('conn_missing')).resolves.toBeNull();
  });

  it('is behind while a change is wanted, and is brought level only by the revision wanted now', async () => {
    const first = await added('tenant-a');
    const second = await added('tenant-b');
    await expect(connections.pending(10)).resolves.toEqual([]);
    await connections.bump(first.id);
    await connections.bump(first.id);
    await expect(connections.pending(10)).resolves.toEqual([first.id]);
    const held = await connections.held(first.id);
    expect(held?.revision).toBe(2);
    const hooks = [
      { target: 'octo/widgets', id: 7, events: ['check_suite'], status: 'active' as const },
      {
        target: 'acme',
        url: 'https://chat.example.com/api/agents/events/in/github/x',
        events: ['check_suite'],
        status: 'failed' as const,
        error: 'forbidden' as const,
        need: 'organization_hooks' as const,
      },
    ];
    // Another change arrived while the pass ran: its webhooks are kept, but it stays behind.
    await connections.bump(first.id);
    await expect(connections.settle(first.id, hooks, 2)).resolves.toBe(false);
    await expect(connections.pending(10)).resolves.toEqual([first.id]);
    await expect(connections.settle(first.id, hooks, 3)).resolves.toBe(true);
    await expect(connections.pending(10)).resolves.toEqual([]);
    // Settled, but not checked against GitHub for longer than the refresh age: taken again.
    await Row.collection.updateOne(
      { id: first.id },
      { $set: { hooksAt: new Date(Date.now() - 7 * 60 * 60 * 1000) } },
    );
    await expect(connections.pending(10, 6 * 60 * 60 * 1000)).resolves.toEqual([first.id]);
    await expect(connections.pending(10)).resolves.toEqual([]);
    // A suspended one waits until it is resumed: it holds no place in the queue.
    await connections.bump(first.id);
    await as('tenant-a', () => connections.mark(first.id, 'suspended'));
    await expect(connections.pending(10, 6 * 60 * 60 * 1000)).resolves.toEqual([]);
    const shown = await as('tenant-a', () => connections.hooks([first.id, second.id]));
    // What the token lacks is shown; GitHub's id and the address are not.
    expect(shown.get(first.id)).toEqual([
      { target: 'octo/widgets', events: ['check_suite'], status: 'active' },
      {
        target: 'acme',
        events: ['check_suite'],
        status: 'failed',
        error: 'forbidden',
        need: 'organization_hooks',
      },
    ]);
    // Another tenant's connection is not listed.
    expect(shown.has(second.id)).toBe(false);
  });

  it('is withdrawn by its own tenant only, and then waits for the job that removes it', async () => {
    const connection = await added('tenant-a');
    await expect(as('tenant-b', () => connections.withdraw(connection.id))).resolves.toBeNull();
    const withdrawn = await as('tenant-a', () => connections.withdraw(connection.id));
    // Suspended in the same write, so nothing queued or paused can start a run through it.
    expect(withdrawn).toMatchObject({ id: connection.id, removing: true, status: 'suspended' });
    await expect(connections.pending(10)).resolves.toEqual([connection.id]);
    // Once its known webhooks are deleted it is a tombstone, swept again only after the grace.
    await connections.tombstone(connection.id);
    await expect(connections.pending(10, undefined, 60_000)).resolves.toEqual([]);
    await expect(connections.held(connection.id)).resolves.toMatchObject({
      removedAt: expect.any(Date),
    });
    await Row.collection.updateOne(
      { id: connection.id },
      { $set: { removedAt: new Date(Date.now() - 120_000) } },
    );
    await expect(connections.pending(10, undefined, 60_000)).resolves.toEqual([connection.id]);
    // Its address stops taking deliveries: the receiver sees it being removed.
    await expect(connections.secrets(connection.id)).resolves.toMatchObject({
      connection: { removing: true },
    });
  });

  it('is listed while it is being removed, with the webhooks it may still have', async () => {
    const [kept, first, second] = [await added(), await added('tenant-a'), await added('tenant-b')];
    const hooks = [{ target: 'octo/widgets', id: 7, events: ['push'], status: 'active' as const }];
    for (const { id } of [kept, first, second]) await connections.settle(id, hooks, 0);
    await expect(connections.withdrawn(10)).resolves.toEqual([]);

    await as('tenant-a', () => connections.withdraw(first.id));
    await as('tenant-b', () => connections.withdraw(second.id));
    await connections.tombstone(second.id);
    const listed = await connections.withdrawn(10);
    expect(listed).toHaveLength(2);
    expect(listed).toEqual(
      expect.arrayContaining([
        { connection: expect.objectContaining({ id: first.id, tenantId: 'tenant-a' }), hooks: 1 },
        { connection: expect.objectContaining({ id: second.id, tenantId: 'tenant-b' }), hooks: 0 },
      ]),
    );
    expect(JSON.stringify(listed)).not.toContain(TOKEN);
    await expect(connections.withdrawn(1)).resolves.toHaveLength(1);
  });

  it('is withdrawn once with the account that added it, in every tenant', async () => {
    const [first, second, other] = [
      await added('tenant-a'),
      await added('tenant-b'),
      await added(),
    ];
    await Row.collection.updateOne({ id: other.id }, { $set: { createdBy: 'user-2' } });
    await as('tenant-a', () =>
      connections.bind({
        provider: 'github',
        installation: '7',
        account: { id: '1', name: 'acme' },
        createdBy: 'user-1',
      }),
    );

    await expect(as('tenant-a', () => connections.withdrawAdded('user-1'))).resolves.toBe(2);
    await expect(as('tenant-a', () => connections.withdrawAdded('user-1'))).resolves.toBe(0);

    const left = await Row.collection.find({ status: 'active' }).sort({ createdAt: 1 }).toArray();
    expect(left.map((row) => row.kind ?? row.installation)).toEqual(['github_token', '7']);
    expect(left[0].id).toBe(other.id);
    expect((await connections.pending(10)).sort()).toEqual([first.id, second.id].sort());
    await expect(connections.held(first.id)).resolves.toMatchObject({ revision: 1 });
  });

  it('is adopted as personal: the migration reads its kind', async () => {
    const connection = await added();
    const [unowned] = await connections.unowned([connection.resourceId as string]);
    expect(unowned).toMatchObject({ createdBy: 'user-1', kind: 'github_token' });
  });

  it('is refused without a tenant in scope, a token or a long enough secret', async () => {
    await expect(
      tenancy.runAsSystem(() =>
        connections.token({
          account: { id: '1', name: 'x' },
          token: TOKEN,
          secret: SECRET,
          createdBy: 'u',
        }),
      ),
    ).rejects.toThrow(/tenant scope/);
    await expect(
      as('tenant-a', () =>
        connections.token({
          account: { id: '1', name: 'x' },
          token: TOKEN,
          secret: 'short',
          createdBy: 'u',
        }),
      ),
    ).rejects.toThrow(/secret/);
  });
});
