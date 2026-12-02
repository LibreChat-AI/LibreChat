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
const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';
/** Distinct `whsec_` secrets of 32 bytes. */
const secret = (fill: number) => `whsec_${Buffer.alloc(32, fill).toString('base64')}`;
const FIRST = secret(1);
const SECOND = secret(2);
const THIRD = secret(3);

let server: MongoMemoryServer;
let Row: Model<ConnectionRecord>;
let connections: Connections;
let createConnections: typeof CreateConnections;
let tenancy: typeof Tenancy;

const as = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
  tenancy.tenantStorage.run({ tenantId }, fn);

/** A row exactly as the database holds it, read past the schema and its hidden paths. */
const raw = async (id: string) => Row.collection.findOne({ id });

const added = (tenantId = TENANT_A, name = 'Alerts', first = FIRST): Promise<Connection> =>
  as(tenantId, async () => connections.source({ name, secret: first, createdBy: 'user-1' }));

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

describe('source', () => {
  it('adds a webhook source to the calling tenant, standing in its own install and account', async () => {
    const connection = await added(TENANT_A, '  Alerts  ');

    expect(connection).toEqual({
      id: expect.stringMatching(/^conn_[0-9a-f-]{36}$/),
      tenantId: TENANT_A,
      provider: 'webhook',
      installation: connection.id,
      account: { id: connection.id, name: 'Alerts' },
      name: 'Alerts',
      status: 'active',
      createdBy: 'user-1',
      resourceId: expect.stringMatching(/^[0-9a-f]{24}$/),
    });
  });

  it('stores the secret encrypted, with when it was added', async () => {
    const before = Date.now();
    const connection = await added();
    const row = await raw(connection.id);

    expect(row?.secrets).toHaveLength(1);
    expect(row?.secrets[0].value).toMatch(/^v3:[0-9a-f]{32}:[0-9a-f]+$/);
    expect(row?.secrets[0].createdAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(Object.keys(row?.secrets[0]).sort()).toEqual(['createdAt', 'value']);
    const text = JSON.stringify(row);
    expect(text).not.toContain(FIRST);
    expect(text).not.toContain(FIRST.slice('whsec_'.length));
  });

  it('encrypts the same secret differently each time', async () => {
    const one = await raw((await added(TENANT_A, 'One')).id);
    const two = await raw((await added(TENANT_A, 'Two')).id);
    expect(one?.secrets[0].value).not.toBe(two?.secrets[0].value);
  });

  it('lets a tenant hold several sources, each its own install', async () => {
    const one = await added(TENANT_A, 'Alerts');
    const two = await added(TENANT_A, 'Alerts');
    const other = await added(TENANT_B, 'Alerts');
    expect(new Set([one.id, two.id, other.id]).size).toBe(3);
    expect(await as(TENANT_A, async () => connections.list())).toHaveLength(2);
    expect(await as(TENANT_B, async () => connections.list())).toHaveLength(1);
  });

  it.each([
    ['no prefix', FIRST.slice('whsec_'.length)],
    ['too short a key', `whsec_${Buffer.alloc(23, 1).toString('base64')}`],
    ['too long a key', `whsec_${Buffer.alloc(65, 1).toString('base64')}`],
    ['URL-safe base64', `whsec_${Buffer.alloc(32, 0xfb).toString('base64url')}`],
    ['space around it', ` ${FIRST} `],
    ['nothing in it', ''],
  ])('stores nothing for a secret with %s, and does not repeat it', async (_, bad) => {
    const attempt = as(TENANT_A, async () =>
      connections.source({ name: 'Alerts', secret: bad, createdBy: 'user-1' }),
    );
    await expect(attempt).rejects.toThrow('whsec_ followed by 24 to 64 bytes');
    const message = await attempt.catch((error: Error) => `${error.message}${error.stack}`);
    if (bad.trim().length > 6) {
      expect(message).not.toContain(bad.trim().slice(6));
    }
    expect(await Row.collection.countDocuments()).toBe(0);
  });

  it.each([
    ['empty', '   '],
    ['over 64 characters', 'n'.repeat(65)],
  ])('stores nothing for a name that is %s', async (_, name) => {
    await expect(added(TENANT_A, name)).rejects.toThrow();
    expect(await Row.collection.countDocuments()).toBe(0);
  });

  it('needs a tenant scope, as binding an install does', async () => {
    await expect(
      tenancy.runAsSystem(async () =>
        connections.source({ name: 'Alerts', secret: FIRST, createdBy: 'user-1' }),
      ),
    ).rejects.toThrow('requires a tenant scope');
  });
});

describe('a secret on every read path', () => {
  it('is never returned, and never loaded unless asked for by name', async () => {
    const connection = await added();
    const read = await as(TENANT_A, async () => ({
      get: await connections.get(connection.id),
      list: await connections.list(),
      resolve: await connections.resolve({ id: connection.id }),
      byInstall: await connections.resolve({ provider: 'webhook', installation: connection.id }),
      mark: await connections.mark(connection.id, 'suspended'),
      rotate: await connections.rotate(connection.id, SECOND),
      retire: await connections.retire(connection.id),
    }));

    expect(read.get).toEqual(connection);
    expect(read.resolve).toEqual(connection);
    expect(read.byInstall).toEqual(connection);
    expect(read.list).toEqual([connection]);
    const text = JSON.stringify(read);
    expect(text).not.toContain('secrets');
    expect(text).not.toContain('v3:');
    for (const sent of [FIRST, SECOND]) {
      expect(text).not.toContain(sent.slice('whsec_'.length));
    }
    // A query that does not name the path gets a row without it.
    const row = await tenancy.runAsSystem(async () =>
      Row.findOne({ id: connection.id }).lean<ConnectionRecord>(),
    );
    expect(row).not.toBeNull();
    expect(row && 'secrets' in row).toBe(false);
  });
});

describe('secrets', () => {
  it('gives the source and its secrets in the clear, whichever tenant asks', async () => {
    const connection = await added(TENANT_A);

    const expected = { connection, secrets: [FIRST] };
    expect(await connections.secrets(connection.id)).toEqual(expected);
    expect(await as(TENANT_B, async () => connections.secrets(connection.id))).toEqual(expected);
    expect(await tenancy.runAsSystem(async () => connections.secrets(connection.id))).toEqual(
      expected,
    );
  });

  it('reports a suspended source as suspended, for the caller to refuse', async () => {
    const connection = await added();
    await as(TENANT_A, async () => connections.mark(connection.id, 'suspended'));
    const held = await connections.secrets(connection.id);
    expect(held?.connection.status).toBe('suspended');
    expect(held?.secrets).toEqual([FIRST]);
  });

  it('is null for an id no source has, and for an install', async () => {
    const install = await as(TENANT_A, async () =>
      connections.bind({
        provider: 'github',
        installation: '1001',
        account: { id: '77', name: 'octo' },
        createdBy: 'user-1',
      }),
    );
    expect(install.ok).toBe(true);
    expect(await connections.secrets('conn_none')).toBeNull();
    expect(await connections.secrets(install.ok ? install.value.id : '')).toBeNull();
  });

  it('fails loudly when a stored secret cannot be decrypted', async () => {
    const connection = await added();
    await Row.collection.updateOne(
      { id: connection.id },
      { $set: { 'secrets.0.value': 'not-an-encrypted-value' } },
    );
    await expect(connections.secrets(connection.id)).rejects.toThrow('Not a v3 encrypted value');
  });
});

describe('rotate and retire', () => {
  const secretsOf = async (id: string) => (await connections.secrets(id))?.secrets;

  it('holds both secrets through a rotation, oldest first, then only the new one', async () => {
    const connection = await added();

    const rotated = await as(TENANT_A, async () => connections.rotate(connection.id, SECOND));
    expect(rotated).toEqual({ ok: true, value: connection });
    expect(await secretsOf(connection.id)).toEqual([FIRST, SECOND]);

    const retired = await as(TENANT_A, async () => connections.retire(connection.id));
    expect(retired).toEqual({ ok: true, value: connection });
    expect(await secretsOf(connection.id)).toEqual([SECOND]);
  });

  it('does not take a third secret', async () => {
    const connection = await added();
    await as(TENANT_A, async () => connections.rotate(connection.id, SECOND));

    expect(await as(TENANT_A, async () => connections.rotate(connection.id, THIRD))).toEqual({
      ok: false,
      error: { code: 'full' },
    });
    expect(await secretsOf(connection.id)).toEqual([FIRST, SECOND]);
  });

  it('does not retire the only secret', async () => {
    const connection = await added();

    expect(await as(TENANT_A, async () => connections.retire(connection.id))).toEqual({
      ok: false,
      error: { code: 'single' },
    });
    expect(await secretsOf(connection.id)).toEqual([FIRST]);
  });

  it('takes one of several rotations started together', async () => {
    const connection = await added();
    const results = await as(TENANT_A, async () =>
      Promise.all([4, 5, 6, 7, 8].map((fill) => connections.rotate(connection.id, secret(fill)))),
    );

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok && result.error.code === 'full')).toHaveLength(4);
    expect((await raw(connection.id))?.secrets).toHaveLength(2);
    expect((await secretsOf(connection.id))?.[0]).toBe(FIRST);
  });

  it('retires once when asked several times together', async () => {
    const connection = await added();
    await as(TENANT_A, async () => connections.rotate(connection.id, SECOND));
    const results = await as(TENANT_A, async () =>
      Promise.all([1, 2, 3, 4].map(() => connections.retire(connection.id))),
    );

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok && result.error.code === 'single')).toHaveLength(
      3,
    );
    expect(await secretsOf(connection.id)).toEqual([SECOND]);
  });

  it("leaves another tenant's source alone, as if it were not there", async () => {
    const connection = await added(TENANT_A);
    await as(TENANT_A, async () => connections.rotate(connection.id, SECOND));
    const missing = { ok: false, error: { code: 'missing' } };

    expect(await as(TENANT_B, async () => connections.rotate(connection.id, THIRD))).toEqual(
      missing,
    );
    expect(await as(TENANT_B, async () => connections.retire(connection.id))).toEqual(missing);
    expect(await as(TENANT_A, async () => connections.rotate('conn_none', THIRD))).toEqual(missing);
    expect(await as(TENANT_A, async () => connections.retire('conn_none'))).toEqual(missing);
    expect(await secretsOf(connection.id)).toEqual([FIRST, SECOND]);
  });

  it('is not changed by a caller with no tenant, which has only its own', async () => {
    const connection = await added(TENANT_A);
    await as(TENANT_A, async () => connections.rotate(connection.id, SECOND));
    const missing = { ok: false, error: { code: 'missing' } };

    expect(await connections.rotate(connection.id, THIRD)).toEqual(missing);
    expect(await connections.retire(connection.id)).toEqual(missing);
    expect(await tenancy.runAsSystem(async () => connections.retire(connection.id))).toEqual(
      missing,
    );
    expect(await secretsOf(connection.id)).toEqual([FIRST, SECOND]);

    const loose = await connections.source({ name: 'Loose', secret: FIRST, createdBy: 'user-1' });
    expect(loose.tenantId).toBeUndefined();
    expect((await connections.rotate(loose.id, SECOND)).ok).toBe(true);
    expect(await as(TENANT_A, async () => connections.retire(loose.id))).toEqual(missing);
    expect(await secretsOf(loose.id)).toEqual([FIRST, SECOND]);
  });

  it('gives an install no secret', async () => {
    const install = await as(TENANT_A, async () =>
      connections.bind({
        provider: 'github',
        installation: '1001',
        account: { id: '77', name: 'octo' },
        createdBy: 'user-1',
      }),
    );
    const id = install.ok ? install.value.id : '';
    const missing = { ok: false, error: { code: 'missing' } };

    expect(await as(TENANT_A, async () => connections.rotate(id, FIRST))).toEqual(missing);
    expect(await as(TENANT_A, async () => connections.retire(id))).toEqual(missing);
    const row = await raw(id);
    expect(row).not.toBeNull();
    expect(row && 'secrets' in row).toBe(false);
    expect(row && 'name' in row).toBe(false);
  });

  it('adds nothing for a secret that is not one', async () => {
    const connection = await added();
    await expect(
      as(TENANT_A, async () => connections.rotate(connection.id, 'whsec_short')),
    ).rejects.toThrow('whsec_ followed by 24 to 64 bytes');
    expect(await secretsOf(connection.id)).toEqual([FIRST]);
  });
});

describe('sources', () => {
  it("lists the caller's sources alone, newest first, with how many secrets each holds", async () => {
    const older = await added(TENANT_A, 'Older');
    const newer = await added(TENANT_A, 'Newer', SECOND);
    await added(TENANT_B, 'Elsewhere');
    await as(TENANT_A, async () =>
      connections.bind({
        provider: 'github',
        installation: '42',
        account: { id: '7', name: 'acme' },
        createdBy: 'user-1',
      }),
    );
    await as(TENANT_A, async () => connections.rotate(older.id, THIRD));

    const read = jest.spyOn(Row, 'aggregate');
    const listed = await as(TENANT_A, async () => connections.sources());

    expect(listed).toEqual([
      { connection: newer, held: 1 },
      { connection: older, held: 2 },
    ]);
    expect(JSON.stringify(listed)).not.toContain('v3:');
    // The secrets are counted where they are stored: the rows read back never hold them.
    const rows = (await read.mock.results[0].value) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows.some((row) => 'secrets' in row)).toBe(false);
    read.mockRestore();
  });
});

describe('add', () => {
  const draft = (fill: number, name = `Source ${fill}`) => ({
    name,
    secret: secret(fill),
    createdBy: 'user-1',
  });

  it('adds sources up to the limit, then refuses one more', async () => {
    const first = await as(TENANT_A, async () => connections.add(draft(1), 2));
    const second = await as(TENANT_A, async () => connections.add(draft(2), 2));
    const third = await as(TENANT_A, async () => connections.add(draft(3), 2));

    expect(first.ok && second.ok).toBe(true);
    expect(third).toEqual({ ok: false, error: { code: 'full' } });
    expect(await Row.collection.countDocuments({ tenantId: TENANT_A })).toBe(2);
  });

  it('holds no more than the limit when adds race, on any number of servers', async () => {
    const results = await as(TENANT_A, async () =>
      Promise.all([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((fill) => connections.add(draft(fill), 3))),
    );

    expect(results.filter((result) => result.ok)).toHaveLength(3);
    expect(results.filter((result) => !result.ok && result.error.code === 'full')).toHaveLength(7);
    expect(await Row.collection.countDocuments({ tenantId: TENANT_A })).toBe(3);
  });

  it("counts each tenant's sources on their own", async () => {
    await as(TENANT_A, async () => connections.add(draft(1), 1));
    expect((await as(TENANT_A, async () => connections.add(draft(2), 1))).ok).toBe(false);
    expect((await as(TENANT_B, async () => connections.add(draft(3), 1))).ok).toBe(true);
  });

  it("gives a removed source's place to the next add", async () => {
    const kept = await as(TENANT_A, async () => connections.add(draft(1), 1));
    if (!kept.ok) throw new Error('expected a source');
    await as(TENANT_A, async () => connections.remove(kept.value.id));
    expect((await as(TENANT_A, async () => connections.add(draft(2), 1))).ok).toBe(true);
  });

  it('counts no install against the limit, and returns no place', async () => {
    await as(TENANT_A, async () =>
      connections.bind({
        provider: 'github',
        installation: '42',
        account: { id: '7', name: 'acme' },
        createdBy: 'user-1',
      }),
    );
    const added = await as(TENANT_A, async () => connections.add(draft(1), 1));

    expect(added.ok).toBe(true);
    if (added.ok) expect(added.value).not.toHaveProperty('slot');
  });
});

describe('a source among installs', () => {
  it('cannot be bound as an install, which would leave it without a secret', async () => {
    const binding = {
      provider: 'webhook',
      installation: 'anything',
      account: { id: '1', name: 'none' },
      createdBy: 'user-1',
    } as unknown as Parameters<Connections['bind']>[0];

    await expect(as(TENANT_A, async () => connections.bind(binding))).rejects.toThrow(
      'added with source',
    );
    expect(await Row.collection.countDocuments()).toBe(0);
  });

  it('is removed whole, secrets included', async () => {
    const connection = await added();
    expect(await as(TENANT_B, async () => connections.remove(connection.id))).toBe(false);
    expect(await as(TENANT_A, async () => connections.remove(connection.id))).toBe(true);
    expect(await Row.collection.countDocuments()).toBe(0);
    expect(await connections.secrets(connection.id)).toBeNull();
  });

  it.each([
    ['none', 0],
    ['three', 3],
  ])('is refused by the collection itself with %s secrets', async (_, count) => {
    const sealed = Array.from({ length: count }, () => ({
      value: 'v3:00:00',
      createdAt: new Date(),
    }));
    const write = as(TENANT_A, async () =>
      Row.create({
        id: 'conn_direct',
        provider: 'webhook',
        installation: 'conn_direct',
        account: { id: 'conn_direct', name: 'Direct' },
        name: 'Direct',
        status: 'active',
        createdBy: 'user-1',
        secrets: sealed,
      }),
    );
    await expect(write).rejects.toThrow(/secrets/);
  });
});
