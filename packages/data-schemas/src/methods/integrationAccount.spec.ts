import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { Model } from 'mongoose';
import type {
  createIntegrationAccounts as CreateIntegrationAccounts,
  IntegrationAccountDraft,
  IntegrationAccounts,
} from './integrationAccount';
import type { createConnections as CreateConnections, Connections } from './connection';
import type { IntegrationAccountRecord } from '~/models/integrationAccount';
import type * as Isolation from '~/models/plugins/tenantIsolation';
import type * as Tenancy from '~/config/tenantContext';
import type * as Crypto from '~/crypto';
import type { IToken } from '~/types';

process.env.CREDS_KEY = 'c'.repeat(64);
process.env.CREDS_IV = 'd'.repeat(32);

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const A = 'tenant-a';
const B = 'tenant-b';
const U1 = new mongoose.Types.ObjectId().toHexString();
const U2 = new mongoose.Types.ObjectId().toHexString();

let server: MongoMemoryServer;
let TokenModel: Model<IToken>;
let accounts: IntegrationAccounts;
let connections: Connections;
let createIntegrationAccounts: typeof CreateIntegrationAccounts;
let createConnections: typeof CreateConnections;
let tenancy: typeof Tenancy;
let isolation: typeof Isolation;
let cryptoMod: typeof Crypto;

const as = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
  tenancy.tenantStorage.run({ tenantId }, fn);

const draft = (overrides: Partial<IntegrationAccountDraft> = {}): IntegrationAccountDraft => ({
  user: U1,
  provider: 'github',
  account: { id: '101', login: 'alice-work' },
  client: 'oauth_app',
  ...overrides,
});

beforeAll(async () => {
  [tenancy, isolation, cryptoMod, { createIntegrationAccounts }, { createConnections }] =
    await Promise.all([
      import('~/config/tenantContext'),
      import('~/models/plugins/tenantIsolation'),
      import('~/crypto'),
      import('./integrationAccount'),
      import('./connection'),
    ]);
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, 60_000);

beforeEach(async () => {
  for (const name of ['IntegrationAccount', 'AgentEventConnection', 'Token']) {
    if (mongoose.models[name]) mongoose.deleteModel(name);
  }
  accounts = createIntegrationAccounts(mongoose);
  connections = createConnections(mongoose);
  TokenModel = mongoose.models.Token as Model<IToken>;
  const AccountModel = mongoose.models.IntegrationAccount as Model<IntegrationAccountRecord>;
  await tenancy.runAsSystem(() =>
    Promise.all([
      AccountModel.deleteMany({}),
      mongoose.models.AgentEventConnection.deleteMany({}),
      TokenModel.deleteMany({}),
    ]),
  );
});

afterEach(() => {
  delete process.env.TENANT_ISOLATION_STRICT;
  isolation._resetStrictCache();
});

describe('IntegrationAccounts', () => {
  it('supports multi-account per-feature defaults, limits, updates, and removal', async () => {
    const first = await as(A, () =>
      accounts.upsert(
        draft({
          host: 'GitHub.COM:443',
          clientId: 'client-1',
          scopes: ['repo', 'admin:repo_hook', 'repo'],
          features: { pulls: true, events: true },
        }),
        { limit: 2 },
      ),
    );
    if (!first.ok) throw new Error('expected first');
    expect(first.created).toBe(true);
    expect(first.value).toMatchObject({
      tenantId: A,
      host: 'github.com',
      scopes: ['repo', 'admin:repo_hook'],
      defaults: { pulls: false, events: false, tools: false },
    });
    expect('credential' in first.value).toBe(false);

    const second = await as(A, () =>
      accounts.upsert(
        draft({
          account: { id: '102', login: 'alice-personal' },
          client: 'github_app',
          features: { pulls: true, tools: true },
        }),
        { limit: 2 },
      ),
    );
    if (!second.ok) throw new Error('expected second');

    const over = await as(A, () =>
      accounts.upsert(draft({ account: { id: '103' } }), { limit: 2 }),
    );
    expect(over).toEqual({ ok: false, error: { code: 'limit' } });

    expect((await as(A, () => accounts.setDefault(U1, first.value.id, 'events'))).ok).toBe(true);
    expect((await as(A, () => accounts.setDefault(U1, first.value.id, 'pulls'))).ok).toBe(true);
    expect((await as(A, () => accounts.setDefault(U1, second.value.id, 'pulls'))).ok).toBe(true);
    expect((await as(A, () => accounts.getDefault(U1, 'github', 'github.com', 'pulls')))?.id).toBe(
      second.value.id,
    );
    expect((await as(A, () => accounts.getDefault(U1, 'github', 'github.com', 'events')))?.id).toBe(
      first.value.id,
    );

    const updated = await as(A, () =>
      accounts.update(U1, first.value.id, {
        account: { name: 'Alice Work' },
        features: { tools: true },
        status: 'missing_permission',
        reason: 'missing_scope',
        checkedAt: new Date('2026-12-14T00:00:00.000Z'),
      }),
    );
    expect(updated).toMatchObject({
      account: { id: '101', login: 'alice-work', name: 'Alice Work' },
      features: { pulls: true, events: true, tools: true },
      status: 'missing_permission',
      reason: 'missing_scope',
    });
    expect(
      (await as(A, () => accounts.update(U1, first.value.id, { status: 'active' })))?.reason,
    ).toBeUndefined();
    expect(
      (await as(A, () => accounts.get(U1, { provider: 'github', accountId: '101' })))?.id,
    ).toBe(first.value.id);
    expect((await as(A, () => accounts.remove(U1, first.value.id)))?.credential.type).toBe(
      'integration_oauth',
    );
    expect(await as(A, () => accounts.get(U1, first.value.id))).toBeNull();
  });

  it('isolates accounts across tenants and users and enforces strict and system-scope rules', async () => {
    const a = await as(A, () => accounts.upsert(draft({ account: { id: '201' } })));
    if (!a.ok) throw new Error('expected a');
    expect(await as(B, () => accounts.get(U1, a.value.id))).toBeNull();
    expect(await as(B, () => accounts.list(U1))).toEqual([]);
    expect(await as(A, () => accounts.get(U2, a.value.id))).toBeNull();
    expect(await accounts.get(U1, a.value.id)).toBeNull();
    expect((await as(B, () => accounts.upsert(draft({ account: { id: '201' } })))).ok).toBe(true);
    await expect(
      as(tenancy.SYSTEM_TENANT_ID, () => accounts.upsert(draft({ account: { id: '9' } }))),
    ).rejects.toThrow(/tenant scope/);
    process.env.TENANT_ISOLATION_STRICT = 'true';
    isolation._resetStrictCache();
    await expect(accounts.list(U1)).rejects.toThrow();
  });

  it('encrypts tokens at rest, enforces CAS, and reads legacy v2 pr_oauth rows', async () => {
    const created = await as(A, () =>
      accounts.upsert(draft({ provider: 'linear', account: { id: 'l-1' } })),
    );
    if (!created.ok) throw new Error('expected created');
    const w = await as(A, () =>
      accounts.writeToken(U1, created.value.id, '{"accessToken":"lin_sec"}', 3600, null),
    );
    if (!w.ok) throw new Error('expected write');

    const held = await as(A, () => accounts.credential(U1, created.value.id));
    const raw = await tenancy.runAsSystem(() =>
      TokenModel.findOne({ scope: held!.credential.scope }).lean<IToken>(),
    );
    expect(raw!.token.startsWith('v3:')).toBe(true);
    expect(raw!.token).not.toContain('lin_sec');
    expect((await as(A, () => accounts.readToken(U1, created.value.id)))?.token).toBe(
      '{"accessToken":"lin_sec"}',
    );
    expect(await as(B, () => accounts.readToken(U1, created.value.id))).toBeNull();
    expect(await as(A, () => accounts.readToken(U2, created.value.id))).toBeNull();
    expect(
      await as(A, () => accounts.readToken(U1, created.value.id, new Date(Date.now() + 7_200_000))),
    ).toBeNull();
    expect(
      await as(A, () => accounts.writeToken(U1, created.value.id, 'next', 3600, 'stale')),
    ).toEqual({ ok: false, error: { code: 'conflict' } });
    expect(
      (await as(A, () => accounts.writeToken(U1, created.value.id, 'rot', 3600, w.raw))).ok,
    ).toBe(true);

    const legacyScope = `pr_oauth:${U1}:github:github.com`;
    const legacyCipher = await cryptoMod.encryptV2('{"accessToken":"gho_v2"}');
    await as(A, () =>
      TokenModel.create({
        userId: new mongoose.Types.ObjectId(U1),
        type: 'pr_oauth',
        scope: legacyScope,
        identifier: 'github:github.com',
        token: legacyCipher,
        expiresAt: new Date(Date.now() + 3600_000),
      }),
    );
    const bf = await as(A, () =>
      accounts.upsert(
        draft({
          account: { id: 'bf-1' },
          credential: { type: 'pr_oauth', scope: legacyScope, identifier: 'github:github.com' },
        }),
      ),
    );
    if (!bf.ok) throw new Error('expected bf');
    expect((await as(A, () => accounts.readToken(U1, bf.value.id)))?.token).toBe(
      '{"accessToken":"gho_v2"}',
    );
    expect(await as(A, () => accounts.deleteToken(U1, created.value.id))).toBe(true);
    expect(await as(A, () => accounts.readToken(U1, created.value.id))).toBeNull();
  });

  it('enforces same-tenant, provider, and owner checks on connection.linkIntegration', async () => {
    const connA = await as(A, () =>
      connections.token({
        account: { id: '500', name: 'octo' },
        token: 'ghp_original_token',
        secret: 'webhook-signing-secret-16chars',
        createdBy: U1,
      }),
    );
    const [acctA, acctLin, acctB] = await Promise.all([
      as(A, () => accounts.upsert(draft({ account: { id: '500' } }))),
      as(A, () => accounts.upsert(draft({ provider: 'linear', account: { id: 'l-5' } }))),
      as(B, () => accounts.upsert(draft({ account: { id: '500' } }))),
    ]);
    if (!acctA.ok || !acctLin.ok || !acctB.ok) throw new Error('setup failed');

    expect(await as(A, () => connections.linkIntegration(connA.id, acctB.value.id))).toEqual({
      ok: false,
      error: { code: 'missing_account' },
    });
    expect(await as(A, () => connections.linkIntegration(connA.id, acctLin.value.id))).toEqual({
      ok: false,
      error: { code: 'invalid_provider' },
    });
    expect(await as(A, () => connections.linkIntegration(connA.id, acctA.value.id, U2))).toEqual({
      ok: false,
      error: { code: 'missing_account' },
    });

    const linked = await as(A, () => connections.linkIntegration(connA.id, acctA.value.id, U1));
    expect(linked.ok && linked.value.integration).toBe(acctA.value.id);
    expect((await connections.held(connA.id))?.token).toBe('ghp_original_token');
  });
});
