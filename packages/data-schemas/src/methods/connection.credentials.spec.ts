import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { Model } from 'mongoose';
import type {
  createConnections as CreateConnections,
  Connections,
  HeldCredentials,
} from './connection';
import type { ConnectionRecord } from '~/models/connection';
import { _resetStrictCache } from '~/models/plugins/tenantIsolation';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';

// The key the tokens are encrypted with is read when the crypto module loads, so the store is
// loaded after it is set, as the key spec does.
process.env.CREDS_KEY = 'a'.repeat(64);
process.env.CREDS_IV = 'b'.repeat(32);
let createConnections: typeof CreateConnections;

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const DB_SETUP_TIMEOUT_MS = 60_000;
const WORKSPACE = 'dc844923-f9a4-40a3-825c-dea7747e57d6';

let server: MongoMemoryServer;
let Connection: Model<ConnectionRecord>;
let connections: Connections;

const as = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
  tenantStorage.run({ tenantId }, fn);

const pair = (overrides: Partial<HeldCredentials> = {}): HeldCredentials => ({
  access: 'lin_oauth_access_one_for_specs',
  refresh: 'lin_oauth_refresh_one_for_specs',
  expiresAt: new Date('2026-12-01T10:00:00.000Z'),
  scopes: ['read', 'write'],
  user: '6f0f2f0a-3c1d-4f0e-8a55-0d9a4d1b7c22',
  ...overrides,
});

async function linear(tenantId = 'tenant-a', installation = WORKSPACE) {
  const bound = await as(tenantId, () =>
    connections.bind({
      provider: 'linear',
      installation,
      account: { id: installation, name: 'Example workspace' },
      createdBy: 'user-1',
    }),
  );
  if (!bound.ok) throw new Error('bind refused');
  return bound.value;
}

beforeAll(async () => {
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
  Connection = mongoose.models.AgentEventConnection as Model<ConnectionRecord>;
  await runAsSystem(async () => Connection.deleteMany({}));
});

describe("an install's tokens", () => {
  it('are stored encrypted, and read in the clear only when asked for', async () => {
    const connection = await linear();
    expect(await as('tenant-a', () => connections.grant(connection.id, pair()))).toBe(true);

    const raw = await runAsSystem(() =>
      Connection.findOne({ id: connection.id }).select('+credentials').lean<ConnectionRecord>(),
    );
    expect(raw?.credentials?.access).not.toContain('lin_oauth');
    expect(raw?.credentials?.refresh).not.toContain('lin_oauth');
    expect(raw?.credentials?.spent).toMatch(/^[0-9a-f]{64}$/);

    expect(await connections.credentials({ id: connection.id })).toEqual(pair());
    expect(await connections.credentials({ provider: 'linear', installation: WORKSPACE })).toEqual(
      pair(),
    );
  });

  it('only reads credentials when every binding field matches', async () => {
    const binding = await linear();
    await as('tenant-a', () => connections.grant(binding.id, pair()));
    await expect(connections.credentials({ binding })).resolves.toEqual(pair());
    for (const mismatch of [
      { id: 'conn_missing' },
      { provider: 'github' },
      { installation: 'different-workspace' },
      { tenantId: 'tenant-b' },
      { tenantId: undefined },
    ] as const) {
      await expect(
        connections.credentials({ binding: { ...binding, ...mismatch } }),
      ).resolves.toBeNull();
    }
  });

  it('are on no read a caller is shown, nor on an ordinary find', async () => {
    const connection = await linear();
    await as('tenant-a', () => connections.grant(connection.id, pair()));
    const shown = [
      await as('tenant-a', () => connections.get(connection.id)),
      ...(await as('tenant-a', () => connections.list())),
      await connections.resolve({ id: connection.id }),
    ];
    for (const view of shown) {
      expect(view).not.toHaveProperty('credentials');
      expect(JSON.stringify(view)).not.toContain('lin_oauth');
    }
    const plain = await runAsSystem(() =>
      Connection.findOne({ id: connection.id }).lean<ConnectionRecord>(),
    );
    expect(plain).not.toHaveProperty('credentials');
  });

  it("are granted only to the caller's own connection", async () => {
    const theirs = await linear('tenant-b');
    expect(await as('tenant-a', () => connections.grant(theirs.id, pair()))).toBe(false);
    expect(await connections.credentials({ id: theirs.id })).toBeNull();
  });

  it("are not granted to a tenant's connection by a caller with no tenant", async () => {
    const theirs = await linear('tenant-b');
    expect(await connections.grant(theirs.id, pair())).toBe(false);
    expect(await connections.credentials({ id: theirs.id })).toBeNull();
  });

  it('are null for a connection that holds none, and for one that does not exist', async () => {
    const connection = await linear();
    expect(await connections.credentials({ id: connection.id })).toBeNull();
    expect(await connections.credentials({ id: 'conn_missing' })).toBeNull();
  });
});

describe('binding with tokens', () => {
  const binding = (tokens: HeldCredentials) => ({
    provider: 'linear' as const,
    installation: WORKSPACE,
    account: { id: WORKSPACE, name: 'Example workspace' },
    createdBy: 'user-1',
    credentials: tokens,
  });

  it('saves them encrypted in the same write that makes the connection', async () => {
    const bound = await as('tenant-a', () => connections.bind(binding(pair())));
    if (!bound.ok) throw new Error('bind refused');
    expect(bound.value).not.toHaveProperty('credentials');
    expect(JSON.stringify(bound.value)).not.toContain('lin_oauth');

    const raw = await runAsSystem(() =>
      Connection.findOne({ id: bound.value.id }).select('+credentials').lean<ConnectionRecord>(),
    );
    expect(raw?.credentials?.access).not.toContain('lin_oauth');
    expect(await connections.credentials({ id: bound.value.id })).toEqual(pair());
  });

  it("replaces them when the caller's side binds the install again, keeping the connection", async () => {
    const first = await as('tenant-a', () => connections.bind(binding(pair())));
    const next = pair({ access: 'lin_oauth_access_two', refresh: 'lin_oauth_refresh_two' });
    const again = await as('tenant-a', () => connections.bind(binding(next)));
    if (!first.ok || !again.ok) throw new Error('bind refused');
    expect(again.value.id).toBe(first.value.id);
    expect(await connections.credentials({ id: first.value.id })).toEqual(next);
  });

  it('leaves the tokens of an install held elsewhere as they are', async () => {
    const theirs = await as('tenant-b', () => connections.bind(binding(pair())));
    if (!theirs.ok) throw new Error('bind refused');
    const taken = await as('tenant-a', () =>
      connections.bind(binding(pair({ access: 'lin_oauth_access_intruder' }))),
    );
    expect(taken).toEqual({ ok: false, error: { code: 'taken' } });
    expect(await connections.credentials({ id: theirs.value.id })).toEqual(pair());
  });

  it('keeps tokens a rebind without any did not bring', async () => {
    const first = await as('tenant-a', () => connections.bind(binding(pair())));
    if (!first.ok) throw new Error('bind refused');
    const { credentials: _omitted, ...bare } = binding(pair());
    await as('tenant-a', () => connections.bind(bare));
    expect(await connections.credentials({ id: first.value.id })).toEqual(pair());
  });
});

describe('renewing tokens', () => {
  const next = pair({
    access: 'lin_oauth_access_two_for_specs',
    refresh: 'lin_oauth_refresh_two_for_specs',
    expiresAt: new Date('2026-12-02T10:00:00.000Z'),
  });

  it('saves the new pair while the held refresh token is the one spent', async () => {
    const connection = await linear();
    await as('tenant-a', () => connections.grant(connection.id, pair()));
    expect(await connections.renew(connection.id, pair().refresh, next)).toEqual({ ok: true });
    expect(await connections.credentials({ id: connection.id })).toEqual(next);
  });

  it('saves only the first of two renewals that spent the same refresh token', async () => {
    const connection = await linear();
    await as('tenant-a', () => connections.grant(connection.id, pair()));
    const other = pair({
      access: 'lin_oauth_access_three_for_specs',
      refresh: 'lin_oauth_refresh_three_x',
    });
    const results = await Promise.all([
      connections.renew(connection.id, pair().refresh, next),
      connections.renew(connection.id, pair().refresh, other),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results).toContainEqual({ ok: false, error: { code: 'spent' } });
    const held = await connections.credentials({ id: connection.id });
    expect([next.access, other.access]).toContain(held?.access);
  });

  it('says when the connection is gone', async () => {
    expect(await connections.renew('conn_missing', pair().refresh, next)).toEqual({
      ok: false,
      error: { code: 'missing' },
    });
  });
});

describe('connections whose tokens lapse', () => {
  it("lists a provider's connections lapsing before a time, soonest first, up to a limit", async () => {
    const at = (hour: number) => new Date(Date.UTC(2026, 11, 1, hour));
    const ids: string[] = [];
    for (const [hour, workspace] of [
      [12, '11111111-2222-4333-8444-555555555555'],
      [10, '22222222-2222-4333-8444-555555555555'],
      [11, '33333333-2222-4333-8444-555555555555'],
      [20, '44444444-2222-4333-8444-555555555555'],
    ] as const) {
      const connection = await linear('tenant-a', workspace);
      await as('tenant-a', () => connections.grant(connection.id, pair({ expiresAt: at(hour) })));
      ids.push(connection.id);
    }
    await linear('tenant-a', '55555555-2222-4333-8444-555555555555');
    const lapsing = await connections.lapsing('linear', at(13), 10);
    expect(lapsing.map((row) => row.id)).toEqual([ids[1], ids[2], ids[0]]);
    expect(lapsing[0]).toEqual({
      id: ids[1],
      installation: '22222222-2222-4333-8444-555555555555',
      expiresAt: at(10),
      failures: 0,
    });
    expect(await connections.lapsing('linear', at(13), 2)).toHaveLength(2);
    expect(await connections.lapsing('github', at(23), 10)).toEqual([]);
  });
});

describe('the system reads, where every read must name a tenant', () => {
  const original = process.env.TENANT_ISOLATION_STRICT;

  beforeEach(() => {
    process.env.TENANT_ISOLATION_STRICT = 'true';
    _resetStrictCache();
  });

  afterEach(() => {
    if (original === undefined) delete process.env.TENANT_ISOLATION_STRICT;
    else process.env.TENANT_ISOLATION_STRICT = original;
    _resetStrictCache();
  });

  it('read, renew, defer and list tokens with no tenant in scope', async () => {
    const connection = await linear();
    await as('tenant-a', () => connections.grant(connection.id, pair()));

    expect(await connections.credentials({ id: connection.id })).toEqual(pair());
    const next = pair({ access: 'lin_oauth_access_two', refresh: 'lin_oauth_refresh_two' });
    expect(await connections.renew(connection.id, pair().refresh, next)).toEqual({ ok: true });
    expect(await connections.renew(connection.id, pair().refresh, next)).toEqual({
      ok: false,
      error: { code: 'spent' },
    });
    const later = new Date('2026-12-02T00:00:00.000Z');
    expect(await connections.lapsing('linear', later, 10)).toHaveLength(1);
    expect(await connections.defer(connection.id, later)).toBe(true);
    expect(await connections.defer(connection.id, later, later)).toBe(true);
    expect(await connections.recovering('linear')).toEqual(later);
  });
});

describe('an install whose renewal failed', () => {
  const at = (hour: number) => new Date(Date.UTC(2026, 11, 1, hour));

  it('is left out of the lapsing list until the time it was deferred to', async () => {
    const first = await linear('tenant-a', '11111111-2222-4333-8444-555555555555');
    const second = await linear('tenant-a', '22222222-2222-4333-8444-555555555555');
    await as('tenant-a', () => connections.grant(first.id, pair({ expiresAt: at(9) })));
    await as('tenant-a', () => connections.grant(second.id, pair({ expiresAt: at(10) })));
    const listed = async (now: number) =>
      (await connections.lapsing('linear', at(13), 1, at(now))).map((row) => row.id);

    expect(await listed(8)).toEqual([first.id]);
    expect(await connections.defer(first.id, at(12))).toBe(true);
    // The earliest is put off, so the next is reached instead of the same one every pass.
    expect(await listed(8)).toEqual([second.id]);
    // Once its time comes, it is listed again, soonest first.
    expect(await listed(12)).toEqual([first.id]);
  });

  it('counts the failures in a row, which the next try is timed by', async () => {
    const connection = await linear();
    await as('tenant-a', () => connections.grant(connection.id, pair({ expiresAt: at(9) })));
    const failures = async () =>
      (await connections.lapsing('linear', at(13), 10, at(23))).map((row) => row.failures);
    expect(await failures()).toEqual([0]);
    expect(await connections.defer(connection.id, at(10))).toBe(true);
    expect(await connections.defer(connection.id, at(11))).toBe(true);
    expect(await failures()).toEqual([2]);
  });

  it('keeps the first of a run of lost outcomes, apart from the failure count', async () => {
    const connection = await linear();
    await as('tenant-a', () => connections.grant(connection.id, pair({ expiresAt: at(9) })));
    const row = async () => (await connections.lapsing('linear', at(13), 10, at(23)))[0];
    expect(await connections.defer(connection.id, at(10), at(8))).toBe(true);
    expect(await connections.defer(connection.id, at(11), at(9))).toBe(true);
    expect(await row()).toMatchObject({ failures: 0, lostAt: at(8) });
    // A refusal counts as a failure and ends the run.
    expect(await connections.defer(connection.id, at(12))).toBe(true);
    const refused = await row();
    expect(refused.failures).toBe(1);
    expect(refused.lostAt).toBeUndefined();
  });

  it('is listed first while recovering a lost answer, ahead of tokens that lapse sooner', async () => {
    const lapsing = await linear('tenant-a', '11111111-2222-4333-8444-555555555555');
    const lost = await linear('tenant-a', '22222222-2222-4333-8444-555555555555');
    await as('tenant-a', () => connections.grant(lapsing.id, pair({ expiresAt: at(9) })));
    await as('tenant-a', () => connections.grant(lost.id, pair({ expiresAt: at(12) })));
    expect(await connections.defer(lost.id, at(10), at(8))).toBe(true);
    const listed = async (now: number, limit: number) =>
      (await connections.lapsing('linear', at(13), limit, at(now))).map((row) => row.id);
    // Not yet due again: only the other is listed.
    expect(await listed(9, 10)).toEqual([lapsing.id]);
    // Due again: listed first, and kept within a limit of one.
    expect(await listed(10, 10)).toEqual([lost.id, lapsing.id]);
    expect(await listed(10, 1)).toEqual([lost.id]);
  });

  it('answers the soonest stored time a recovering install is tried again', async () => {
    const first = await linear('tenant-a', '11111111-2222-4333-8444-555555555555');
    const second = await linear('tenant-a', '22222222-2222-4333-8444-555555555555');
    const backing = await linear('tenant-a', '33333333-2222-4333-8444-555555555555');
    for (const connection of [first, second, backing]) {
      await as('tenant-a', () => connections.grant(connection.id, pair({ expiresAt: at(12) })));
    }
    expect(await connections.recovering('linear')).toBeNull();
    // A refusal's backoff is no recovery deadline.
    expect(await connections.defer(backing.id, at(9))).toBe(true);
    expect(await connections.recovering('linear')).toBeNull();
    expect(await connections.defer(first.id, at(11), at(8))).toBe(true);
    expect(await connections.defer(second.id, at(10), at(8))).toBe(true);
    expect(await connections.recovering('linear')).toEqual(at(10));
    expect(await connections.recovering('github')).toBeNull();
    // Saved tokens end the recovery.
    const next = pair({ refresh: 'lin_oauth_refresh_two', expiresAt: at(20) });
    expect(await connections.renew(second.id, pair().refresh, next)).toEqual({ ok: true });
    expect(await connections.recovering('linear')).toEqual(at(11));
  });

  it('is listed again as usual, its failures cleared, once a renewal saves new tokens', async () => {
    const connection = await linear();
    await as('tenant-a', () => connections.grant(connection.id, pair({ expiresAt: at(9) })));
    expect(await connections.defer(connection.id, at(20))).toBe(true);
    expect(await connections.defer(connection.id, at(20), at(8))).toBe(true);
    const next = pair({ refresh: 'lin_oauth_refresh_two', expiresAt: at(10) });
    expect(await connections.renew(connection.id, pair().refresh, next)).toEqual({ ok: true });
    const [row] = await connections.lapsing('linear', at(13), 10, at(8));
    expect(row).toMatchObject({ id: connection.id, failures: 0 });
    expect(row.lostAt).toBeUndefined();
  });

  it('cannot be deferred when it is gone or holds no tokens', async () => {
    const connection = await linear();
    expect(await connections.defer(connection.id, at(20))).toBe(false);
    expect(await connections.defer('conn_missing', at(20))).toBe(false);
  });
});
