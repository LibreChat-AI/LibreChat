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

const as = <T>(t: string, fn: () => Promise<T>) => tenancy.tenantStorage.run({ tenantId: t }, fn);
const inA = <T>(fn: () => Promise<T>) => as(A, fn);
const inB = <T>(fn: () => Promise<T>) => as(B, fn);
const add = (t: string, o: Partial<IntegrationAccountDraft> = {}, limit?: number) =>
  as(t, () =>
    accounts.upsert(
      {
        user: U1,
        provider: 'github',
        account: { id: '101', login: 'alice-work' },
        client: 'oauth_app',
        ...o,
      },
      limit == null ? undefined : { limit },
    ),
  );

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
    const first = await add(
      A,
      {
        host: 'GitHub.COM:443',
        clientId: 'client-1',
        scopes: ['repo', 'admin:repo_hook', 'repo'],
        features: { pulls: true, events: true },
      },
      2,
    );
    const second = await add(
      A,
      {
        account: { id: '102', login: 'alice-personal' },
        client: 'github_app',
        features: { pulls: true, tools: true },
      },
      2,
    );
    if (!first.ok || !second.ok) throw new Error('expected accounts');
    expect(first.created).toBe(true);
    expect('credential' in first.value).toBe(false);
    expect(first.value).toMatchObject({
      tenantId: A,
      host: 'github.com',
      scopes: ['repo', 'admin:repo_hook'],
      defaults: { pulls: false, events: false, tools: false },
    });
    expect(await add(A, { account: { id: '103' } }, 2)).toEqual({
      ok: false,
      error: { code: 'limit' },
    });

    const [id1, id2] = [first.value.id, second.value.id];
    await inA(async () => {
      expect((await accounts.setDefault(U1, id1, 'events')).ok).toBe(true);
      expect((await accounts.setDefault(U1, id1, 'pulls')).ok).toBe(true);
      expect((await accounts.setDefault(U1, id2, 'pulls')).ok).toBe(true);
      expect((await accounts.getDefault(U1, 'github', 'github.com', 'pulls'))?.id).toBe(id2);
      expect((await accounts.getDefault(U1, 'github', 'github.com', 'events'))?.id).toBe(id1);
      expect(
        await accounts.update(U1, id1, {
          account: { name: 'Alice Work' },
          features: { tools: true },
          status: 'missing_permission',
          reason: 'missing_scope',
          checkedAt: new Date('2026-12-14T00:00:00.000Z'),
        }),
      ).toMatchObject({
        account: { id: '101', login: 'alice-work', name: 'Alice Work' },
        features: { pulls: true, events: true, tools: true },
        status: 'missing_permission',
        reason: 'missing_scope',
      });
      expect((await accounts.update(U1, id1, { status: 'active' }))?.reason).toBeUndefined();
      expect((await accounts.list(U1, { host: 'GitHub.COM:443' })).map((r) => r.id)).toContain(id1);
      expect((await accounts.get(U1, { provider: 'github', accountId: '101' }))?.id).toBe(id1);
      expect((await accounts.remove(U1, id1))?.credential.type).toBe('integration_oauth');
      expect(await accounts.get(U1, id1)).toBeNull();
    });
  });

  it('erases tenantless accounts without removing the same user in a named tenant', async () => {
    await add(A);
    await accounts.upsert({
      user: U1,
      provider: 'github',
      account: { id: '101' },
      client: 'oauth_app',
    });

    await accounts.deleteForUser(U1);

    expect(await accounts.list(U1)).toEqual([]);
    expect(await inA(() => accounts.list(U1))).toHaveLength(1);
  });

  it('enforces account limits atomically and isolates accounts across tenants and users', async () => {
    const distinct = await Promise.all([
      add(A, { account: { id: 'c-1' } }, 1),
      add(A, { account: { id: 'c-2' } }, 1),
    ]);
    expect(distinct.filter((r) => r.ok)).toHaveLength(1);
    expect(distinct.filter((r) => !r.ok)).toEqual([{ ok: false, error: { code: 'limit' } }]);
    const winner = distinct.find((r) => r.ok)!;
    if (!winner.ok) throw new Error('expected winner');

    const same = await Promise.all([
      add(B, { account: { id: 's-1', name: 'One' } }, 1),
      add(B, { account: { id: 's-1', name: 'Two' } }, 1),
    ]);
    expect(same.every((r) => r.ok)).toBe(true);
    expect(await inB(() => accounts.list(U1))).toHaveLength(1);

    expect(await inB(() => accounts.get(U1, winner.value.id))).toBeNull();
    expect(await inA(() => accounts.get(U2, winner.value.id))).toBeNull();
    expect(await accounts.get(U1, winner.value.id)).toBeNull();
    expect((await add(A, { user: U2, account: { id: '202' } })).ok).toBe(true);
    await inA(async () => {
      await accounts.deleteForUser(U1);
      expect(await accounts.list(U1)).toEqual([]);
      expect(await accounts.list(U2)).toHaveLength(1);
    });
    expect(await inB(() => accounts.list(U1))).toHaveLength(1);
    await expect(add(tenancy.SYSTEM_TENANT_ID, { account: { id: '9' } })).rejects.toThrow(
      /tenant scope/,
    );
    process.env.TENANT_ISOLATION_STRICT = 'true';
    isolation._resetStrictCache();
    await expect(accounts.list(U1)).rejects.toThrow();
  });

  const signIn = (login: string) => ({
    account: { id: '101', login },
    credential: { type: 'pr_oauth' as const, scope: `grant-${login}`, identifier: 'github' },
  });
  const connected = { type: 'integration_oauth' as const, scope: 'flow', identifier: 'github' };
  /** Runs `other` after the next account update found nothing and before its caller goes on. */
  const afterMiss = (other: () => Promise<unknown>) => {
    const { collection } = mongoose.models.IntegrationAccount;
    const update = collection.findOneAndUpdate.bind(collection);
    jest.spyOn(collection, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      const found = await update(...args);
      expect(found).toBeNull();
      await other();
      return found;
    });
  };

  it.each([
    ['', { account: { id: '101', login: 'one' } }, { account: { id: '101', login: 'two' } }],
    [' through an existing sign-in', signIn('one'), signIn('two')],
  ])('connects the same account twice at the same moment%s', async (_name, one, two) => {
    let first: Awaited<ReturnType<typeof add>> | undefined;
    afterMiss(async () => {
      first = await add(A, one, 1);
    });
    const second = await add(A, two, 1);

    expect(first).toMatchObject({ ok: true, created: true });
    expect(second).toMatchObject({
      ok: true,
      created: false,
      value: { account: { login: 'two' } },
    });
    expect(await inA(() => accounts.list(U1))).toHaveLength(1);
  });

  it('refuses an account that is being disconnected, also when that starts meanwhile', async () => {
    const conflict = { ok: false, error: { code: 'conflict' } };
    const disconnect = async () => {
      const made = await add(A);
      if (!made.ok) throw new Error('expected an account');
      await inA(() => accounts.beginRemoval(U1, made.value.id));
    };
    afterMiss(disconnect);
    expect(await add(A)).toEqual(conflict);
    expect(await add(A)).toEqual(conflict);
    expect(await inA(() => accounts.list(U1))).toMatchObject([{ disconnecting: true }]);
  });

  it('does not take the removal of an account in a tenant for one without a tenant', async () => {
    const made = await add(A);
    if (!made.ok) throw new Error('expected an account');
    await inA(() => accounts.beginRemoval(U1, made.value.id));

    const draft: IntegrationAccountDraft = {
      user: U1,
      provider: 'github',
      account: { id: '101', login: 'alice-work' },
      client: 'oauth_app',
    };
    expect(await accounts.upsert(draft)).toMatchObject({ ok: true, created: true });
    expect(await accounts.list(U1)).toHaveLength(1);
  });

  it('refuses an existing sign-in for an account connected on its own, also meanwhile', async () => {
    const conflict = { ok: false, error: { code: 'conflict' } };
    afterMiss(() => add(A, { credential: connected }));
    expect(await add(A, signIn('old'))).toEqual(conflict);
    expect(await add(A, signIn('old'))).toEqual(conflict);
    const [account] = await inA(() => accounts.list(U1));
    expect(await inA(() => accounts.credential(U1, account.id))).toMatchObject({
      account: { account: { login: 'alice-work' } },
      credential: connected,
    });
  });

  it('never changes the account of another person', async () => {
    const mine = await add(A, { credential: connected });
    if (!mine.ok) throw new Error('expected an account');
    const prior = await inA(() => accounts.credential(U1, mine.value.id));
    const draft: IntegrationAccountDraft = {
      user: U2,
      provider: 'github',
      account: { id: '101', login: 'other' },
      client: 'oauth_app',
    };

    expect(await inA(() => accounts.upsert(draft, { prior }))).toEqual({
      ok: false,
      error: { code: 'conflict' },
    });
    expect(await inA(() => accounts.list(U2))).toEqual([]);

    afterMiss(() => add(A, { credential: connected }));
    const theirs = await inA(() => accounts.upsert(draft));
    expect(theirs).toMatchObject({ ok: true, created: true, value: { user: U2 } });
    expect(await inA(() => accounts.credential(U1, mine.value.id))).toMatchObject({
      account: { user: U1, account: { login: 'alice-work' } },
      credential: connected,
    });
  });

  it('encrypts tokens at rest, enforces CAS, and preserves v2 on shared pr_oauth rows', async () => {
    const created = await add(A, { provider: 'linear', account: { id: 'l-1' } });
    if (!created.ok) throw new Error('expected created');
    const id = created.value.id;
    const w = await inA(() => accounts.writeToken(U1, id, '{"accessToken":"lin_sec"}', 3600, null));
    if (!w.ok) throw new Error('expected write');

    const held = await inA(() => accounts.credential(U1, id));
    const raw = await tenancy.runAsSystem(() =>
      TokenModel.findOne({ scope: held!.credential.scope }).lean<IToken>(),
    );
    expect(raw!.token.startsWith('v3:')).toBe(true);
    expect(raw!.token).not.toContain('lin_sec');
    expect(await inB(() => accounts.readToken(U1, id))).toBeNull();

    await inA(async () => {
      expect((await accounts.readToken(U1, id))?.token).toBe('{"accessToken":"lin_sec"}');
      expect(await accounts.readToken(U2, id)).toBeNull();
      expect(await accounts.readToken(U1, id, new Date(Date.now() + 7_200_000))).toBeNull();
      expect(await accounts.writeToken(U1, id, 'next', 3600, 'stale')).toEqual({
        ok: false,
        error: { code: 'conflict' },
      });
      expect((await accounts.writeToken(U1, id, 'rot', 3600, w.raw)).ok).toBe(true);

      const legacyScope = `pr_oauth:${U1}:github:github.com`;
      const legacyCipher = await cryptoMod.encryptV2('{"accessToken":"gho_v2"}');
      await TokenModel.create({
        userId: new mongoose.Types.ObjectId(U1),
        type: 'pr_oauth',
        scope: legacyScope,
        identifier: 'github:github.com',
        token: legacyCipher,
        expiresAt: new Date(Date.now() + 3600_000),
      });
      const bf = await accounts.upsert({
        user: U1,
        provider: 'github',
        account: { id: 'bf-1' },
        client: 'oauth_app',
        credential: { type: 'pr_oauth', scope: legacyScope, identifier: 'github:github.com' },
      });
      if (!bf.ok) throw new Error('expected bf');
      expect((await accounts.readToken(U1, bf.value.id))?.token).toBe('{"accessToken":"gho_v2"}');
      const prWrite = await accounts.writeToken(
        U1,
        bf.value.id,
        '{"accessToken":"gho_v2_rot"}',
        3600,
        legacyCipher,
      );
      if (!prWrite.ok) throw new Error('expected pr_oauth write');
      expect(prWrite.raw.startsWith('v3:')).toBe(false);
      expect(await cryptoMod.decryptV2(prWrite.raw)).toBe('{"accessToken":"gho_v2_rot"}');
      expect((await accounts.readToken(U1, bf.value.id))?.token).toBe(
        '{"accessToken":"gho_v2_rot"}',
      );
      expect(await accounts.deleteToken(U1, id)).toBe(true);
      expect(await accounts.readToken(U1, id)).toBeNull();
    });
  });

  it('enforces same-tenant, provider, and owner checks on connection.linkIntegration', async () => {
    const connA = await inA(() =>
      connections.token({
        account: { id: '500', name: 'octo' },
        token: 'ghp_original_token',
        secret: 'webhook-signing-secret-16chars',
        createdBy: U1,
      }),
    );
    const [acctA, acctLin, acctB] = await Promise.all([
      add(A, { account: { id: '500' } }),
      add(A, { provider: 'linear', account: { id: 'l-5' } }),
      add(B, { account: { id: '500' } }),
    ]);
    if (!acctA.ok || !acctLin.ok || !acctB.ok) throw new Error('setup failed');

    await inA(async () => {
      expect(await connections.linkIntegration(connA.id, acctB.value.id)).toEqual({
        ok: false,
        error: { code: 'missing_account' },
      });
      expect(await connections.linkIntegration(connA.id, acctLin.value.id)).toEqual({
        ok: false,
        error: { code: 'invalid_provider' },
      });
      expect(await connections.linkIntegration(connA.id, acctA.value.id, U2)).toEqual({
        ok: false,
        error: { code: 'missing_account' },
      });
      const linked = await connections.linkIntegration(connA.id, acctA.value.id, U1);
      expect(linked.ok && linked.value.integration).toBe(acctA.value.id);
    });
    expect((await connections.held(connA.id))?.token).toBe('ghp_original_token');
  });
});
