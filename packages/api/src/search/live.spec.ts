import mongoose from 'mongoose';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { configSchema, FileSources } from 'librechat-data-provider';
import {
  createModels,
  createSearchSourceStorage,
  createSearchOwnerReader,
  createSearchTitleReader,
  createPostgresDatabase,
  createPostgresSearchOwners,
  tenantStorage,
} from '@librechat/data-schemas';
import type { AppConfig, PostgresDatabase } from '@librechat/data-schemas';
import type { SearchCandidate, SearchOwner } from './projection';
import type { ProtectedSearch, SearchCandidates } from './live';
import type { SearchPolicy } from './evidence';
import { createSearchInspector } from './evidence';
import { startProtectedSearchHost } from './host';
import { createProtectedSearch } from './live';

const owner = { tenantId: 'tenant-a', userId: 'user-a' };
const other = { ...owner, tenantId: 'tenant-b' };
const peer = { ...owner, userId: 'user-b' };
const key = { conversationId: 'shared-conversation-id', messageId: 'shared-message-id' };
const policy: SearchPolicy = { filters: { messages: { pii: { action: 'redact' } } } };

function row(changes: Partial<SearchCandidate> = {}): SearchCandidate {
  return {
    ...owner,
    ...key,
    revision: 'revision',
    source: 'user_message',
    text: 'common apple',
    expiresAt: null,
    ...changes,
  };
}

it('does not construct the adapter without explicit opt-in', () => {
  const transaction = jest.fn(async () => {
    throw new Error('Disabled search must not open a transaction');
  });
  const db: PostgresDatabase = {
    transaction,
    query: transaction,
    session: transaction,
    close: transaction,
  };
  const candidates: SearchCandidates = { read: async () => [], async *scan() {} };
  const resolvePolicy = jest.fn(async (): Promise<SearchPolicy | undefined> => undefined);
  const config = configSchema.parse({ version: '1.0.0', protectedSearch: {} });
  expect(config.protectedSearch?.enabled).toBe(false);
  expect(config.protectedSearch?.startupRetryMaxMs).toBe(60_000);
  const deps = { db, candidates, resolvePolicy };
  expect(createProtectedSearch(deps)).toBeUndefined();
  expect(createProtectedSearch({ ...deps, config: config.protectedSearch })).toBeUndefined();
  expect(transaction).not.toHaveBeenCalled();
  expect(resolvePolicy).not.toHaveBeenCalled();
});

it.each<[SearchPolicy | undefined]>([
  [undefined],
  [{ legacyPii: {} }],
  [{ filters: { messages: { pii: { action: 'audit' } } }, legacyPii: {} }],
  [{ filters: { messages: { pii: { starterPatterns: [] } } } }],
  [{ filters: { messages: { pii: { fields: ['quote'] } } } }],
  [
    {
      filters: {
        messages: {
          pii: { customPatterns: [{ id: 'invalid', label: 'invalid', regex: '(?=a)' }] },
        },
      },
    },
  ],
])('withholds evidence when canonical text has no valid enforcing rule', (policy) => {
  expect(createSearchInspector(policy)).toBeUndefined();
});

it('inspects the exact canonical bytes and rejects unsafe, oversized and assistant text', () => {
  const inspect = createSearchInspector({
    filters: { messages: { pii: { action: 'redact', maxCharacters: 24 } } },
  });
  expect(inspect?.(row())?.proof).toBe('clean');
  expect(inspect?.(row({ text: 'apple 🍎' }))?.proof).toBe('clean');
  expect(inspect?.(row({ text: 'edited' }))?.binding).not.toEqual(inspect?.(row())?.binding);
  for (const candidate of [
    row({ text: 'sk-not-for-search' }),
    row({ text: 'a'.repeat(25) }),
    row({ text: 'a\0b' }),
    row({ text: '\ud800' }),
    row({ source: 'assistant_reply' }),
  ]) {
    expect(inspect?.(candidate)).toBeUndefined();
  }
});

const databaseUrl = process.env.PG_TEST_URL;
const postgres = databaseUrl ? describe : describe.skip;
postgres('protected search with disposable PostgreSQL', () => {
  const id = `protected_search_${randomBytes(8).toString('hex')}`;
  const options = {
    max: 6,
    maxWaiting: 20,
    acquireTimeoutMs: 1000,
    queryTimeoutMs: 5000,
    idleTimeoutMs: 1000,
  };
  // Jest evaluates the body of skipped suites, but never runs their hooks.
  const env = databaseUrl ?? 'postgresql://postgres@127.0.0.1:5432/postgres';
  const admin = createPostgresDatabase({ ...options, connectionString: env });
  const fixture = new URL(env);
  fixture.pathname = `/${id}`;
  const provision = createPostgresDatabase({ ...options, connectionString: fixture.toString() });
  fixture.username = id;
  fixture.password = '';
  const runtime = { ...options, connectionString: fixture.toString() };
  const db = createPostgresDatabase(runtime);
  let databaseCreated = false;
  let roleCreated = false;
  let search: ProtectedSearch;
  let current: SearchCandidate[];
  let currentPolicy: SearchPolicy | undefined;
  let scanFails: boolean;
  let policyFails: boolean;
  let finishScan: Promise<void> | undefined;
  let scanStarted: (() => void) | undefined;
  const matches = (scope: SearchOwner, candidate: SearchOwner) =>
    scope.tenantId === candidate.tenantId && scope.userId === candidate.userId;
  const candidates: SearchCandidates = {
    async read(scope, keys) {
      return current.filter(
        (candidate) =>
          matches(scope, candidate) &&
          keys.some(
            (key) =>
              key.conversationId === candidate.conversationId &&
              key.messageId === candidate.messageId,
          ),
      );
    },
    async *scan(scope) {
      for (const candidate of current) {
        if (matches(scope, candidate)) yield candidate;
      }
      if (matches(scope, owner)) {
        scanStarted?.();
        await finishScan;
      }
      if (scanFails) throw new Error('primary scan interrupted');
    },
  };
  const resolvePolicy = async () => {
    if (policyFails) throw new Error('policy unavailable');
    return currentPolicy;
  };
  const adapter = (db: PostgresDatabase) => {
    const result = createProtectedSearch({
      config: { enabled: true },
      db,
      candidates,
      resolvePolicy,
    });
    if (!result) throw new Error('search fixture not enabled');
    return result;
  };
  const table = 'librechat_protected_search.documents';
  const stored = async () =>
    (await provision.query(`SELECT * FROM ${table} ORDER BY message_id`)).rows;

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${id}`);
    databaseCreated = true;
    await admin.query(`CREATE ROLE ${id} LOGIN`);
    roleCreated = true;
    await provision.query(
      readFileSync(resolve(__dirname, '../../../data-schemas/src/postgres/search.sql'), 'utf8'),
    );
    await provision.query(`GRANT USAGE ON SCHEMA librechat_protected_search TO ${id}`);
    await provision.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO ${id}`);
    search = adapter(db);
  });

  beforeEach(async () => {
    await provision.query(`TRUNCATE ${table}`);
    current = [];
    currentPolicy = policy;
    scanFails = false;
    policyFails = false;
    finishScan = undefined;
    scanStarted = undefined;
  });

  afterAll(async () => {
    await Promise.all([db.close(), provision.close()]);
    try {
      if (databaseCreated) await admin.query(`DROP DATABASE ${id}`);
      if (roleCreated) await admin.query(`DROP ROLE ${id}`);
    } finally {
      await admin.close();
    }
  });

  it('refuses a privileged connection and recovers durable enrollment across hosts', async () => {
    const config = configSchema.parse({
      version: '1.0.0',
      protectedSearch: { enabled: true, intervalMs: 1000, batchSize: 8 },
    }).protectedSearch;
    const mongo = new mongoose.Mongoose();
    const principal = { ...owner, userId: new mongoose.Types.ObjectId().toHexString() };
    const foreign = { ...other, userId: new mongoose.Types.ObjectId().toHexString() };
    let server: MongoMemoryServer | undefined;
    const options = {
      config,
      storage: createSearchSourceStorage(mongo),
      readTitles: createSearchTitleReader(mongo),
      readOwner: createSearchOwnerReader(mongo),
      readConfig: async (): Promise<AppConfig> => ({
        config: { protectedSearch: config },
        filters: policy.filters,
        imageOutputType: 'png',
        fileStrategy: FileSources.local,
      }),
      warn: jest.fn(),
    };
    const role = 'librechat_search_runtime';
    let roleCreated = false;
    let provisioned = false;
    const url = new URL(runtime.connectionString);
    url.username = role;
    const open = () => createPostgresDatabase({ ...runtime, connectionString: url.toString() });
    let host: Awaited<ReturnType<typeof startProtectedSearchHost>>;
    try {
      server = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
      await mongo.connect(server.getUri(), {
        autoIndex: false,
        readPreference: 'secondaryPreferred',
      });
      createModels(mongo);
      for (const scope of [principal, foreign]) {
        const fields = { tenantId: scope.tenantId, user: scope.userId, isTemporary: false };
        await mongo.model('User').collection.insertOne({
          _id: new mongoose.Types.ObjectId(scope.userId),
          tenantId: scope.tenantId,
          role: 'USER',
        });
        await mongo.model('Conversation').collection.insertOne({
          ...fields,
          conversationId: key.conversationId,
          title: scope === principal ? 'Current title' : 'Foreign title',
        });
        await mongo.model('Message').collection.insertOne({
          ...fields,
          ...key,
          isCreatedByUser: true,
          text: scope === principal ? 'approved apple' : 'foreign apple',
        });
      }
      await mongo.model('Message').collection.insertOne({
        ...key,
        messageId: 'withheld',
        tenantId: principal.tenantId,
        user: principal.userId,
        isTemporary: false,
        isCreatedByUser: true,
        text: 'sk-never-index-piicanary',
        privateText: 'sealed-original-piicanary',
      });
      const rejected = await startProtectedSearchHost({
        ...options,
        open: () => createPostgresDatabase({ ...runtime, connectionString: env }),
      });
      expect(rejected?.available).toBe(false);
      await expect(rejected?.search(owner, 'apple', 2)).rejects.toThrow('unavailable');
      await rejected?.close();

      await admin.query(`CREATE ROLE ${role} LOGIN`);
      roleCreated = true;
      host = await startProtectedSearchHost({ ...options, open });
      expect(host?.available).toBe(false);
      await expect(host?.search(principal, 'apple', 2)).rejects.toThrow('unavailable');
      await provision.query(
        readFileSync(
          resolve(__dirname, '../../../data-schemas/src/postgres/searchOwners.sql'),
          'utf8',
        ),
      );
      provisioned = true;
      for (let attempt = 0; attempt < 60 && !host?.available; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!host?.available) throw new Error('Protected search fixture did not start');
      await tenantStorage.run(principal, async () => {
        await expect(host?.search(foreign, 'apple', 2)).resolves.toEqual([]);
        await expect(host?.search(principal, 'apple', 2)).resolves.toEqual([]);
      });
      await host.close();
      host = await startProtectedSearchHost({ ...options, open });
      const waitFor = async (count: number) => {
        for (let attempt = 0; attempt < 60; attempt++) {
          if ((await stored()).length === count) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Protected search did not reconcile');
      };
      await waitFor(1);
      await tenantStorage.run(principal, async () => {
        await expect(host?.search(principal, 'apple', 2)).resolves.toMatchObject([
          { text: 'approved apple', title: 'Current title' },
        ]);
      });
      const indexed = await stored();
      expect(indexed).toHaveLength(1);
      expect(JSON.stringify(indexed)).not.toContain('piicanary');
      await mongo
        .model('User')
        .collection.deleteOne({ _id: new mongoose.Types.ObjectId(principal.userId) });
      await tenantStorage.run(principal, async () => {
        await expect(host?.search(principal, 'apple', 2)).resolves.toEqual([]);
      });
      await waitFor(0);
      const verifier = open();
      try {
        await expect(createPostgresSearchOwners(verifier).assertReady()).resolves.toBeUndefined();
      } finally {
        await verifier.close();
      }
    } finally {
      await host?.close();
      await mongo.disconnect();
      await server?.stop();
      if (provisioned) await provision.query(`DROP OWNED BY ${role}`);
      if (roleCreated) await admin.query(`DROP ROLE ${role}`);
    }
  }, 60_000);

  it('persists only scoped search terms, and hydrates current rows across a new pool', async () => {
    current = [
      row(),
      row({ ...other, text: 'common banana' }),
      row({ ...peer, text: 'common cherry' }),
      row({ messageId: 'assistant', source: 'assistant_reply' }),
      row({ messageId: 'withheld', text: 'common sk-noindex' }),
    ];
    await Promise.all([search.rebuild(owner), search.refresh(other, [key]), search.rebuild(peer)]);
    const rows = await stored();
    expect(rows).toHaveLength(3);
    expect(rows[0]).not.toHaveProperty('text');
    expect(JSON.stringify(rows)).not.toContain('noindex');
    expect((await db.query(`SELECT * FROM ${table}`)).rows).toEqual([]);
    await db.transaction(async (sql) => {
      await sql.query(
        `SELECT set_config('librechat.search_tenant', $1, true),
                set_config('librechat.search_user', $2, true)`,
        [owner.tenantId, owner.userId],
      );
      expect((await sql.query(`SELECT tenant_id, user_id FROM ${table}`)).rows).toEqual([
        { tenant_id: owner.tenantId, user_id: owner.userId },
      ]);
    });
    expect((await db.query(`SELECT * FROM ${table}`)).rows).toEqual([]);
    const restarted = createPostgresDatabase(runtime);
    try {
      const search = adapter(restarted);
      const hits = await Promise.all(
        [owner, other, peer].map((scope) => search.search(scope, 'common', 10)),
      );
      expect(hits.map((rows) => rows.map((row) => row.text))).toEqual([
        ['common apple'],
        ['common banana'],
        ['common cherry'],
      ]);
      await expect(search.search(owner, 'banana', 10)).resolves.toEqual([]);
      await tenantStorage.run(owner, async () => {
        await expect(search.search(other, 'common', 10)).resolves.toEqual([]);
        await search.rebuild(peer);
      });
      current[0] = row({ text: 'common edit' });
      await expect(search.search(owner, 'apple', 10)).resolves.toEqual([]);
      await search.refresh(owner, [key]);
      await expect(search.search(owner, 'edit', 10)).resolves.toMatchObject([
        { text: 'common edit' },
      ]);
      current = current.filter((candidate) => !matches(owner, candidate));
      await expect(search.search(owner, 'edit', 10)).resolves.toEqual([]);
      await search.refresh(owner, [key]);
      expect(await stored()).toHaveLength(2);
    } finally {
      await restarted.close();
    }
  });

  it('withholds revoked hits, removes them on rebuild, and recovers on retry', async () => {
    current = [row(), row({ ...other })];
    await search.rebuild(owner);
    await search.rebuild(other);
    policyFails = true;
    await expect(search.search(owner, 'apple', 10)).rejects.toThrow('policy unavailable');
    await expect(search.rebuild(owner)).rejects.toThrow('policy unavailable');
    expect(await stored()).toHaveLength(2);
    policyFails = false;
    currentPolicy = { filters: { messages: { pii: { action: 'audit' } } } };
    await expect(search.search(owner, 'apple', 10)).resolves.toEqual([]);
    await search.rebuild(owner);
    expect(await stored()).toEqual([expect.objectContaining({ tenant_id: other.tenantId })]);
    currentPolicy = policy;
    await search.rebuild(owner);
    await expect(search.search(owner, 'apple', 10)).resolves.toHaveLength(1);
  });

  it('takes the owner fence before reading and leaves the old index visible until publication', async () => {
    current = [row()];
    await search.rebuild(owner);
    const started = new Promise<void>((resolve) => {
      scanStarted = resolve;
    });
    let release: () => void = () => undefined;
    finishScan = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rebuild = search.rebuild(owner);
    await started;
    const read = jest.spyOn(candidates, 'read');
    let refresh: Promise<void> | undefined;
    try {
      expect(await stored()).toHaveLength(1);
      current = [row({ text: 'new avocado' })];
      refresh = search.refresh(owner, [key]);
      // A different owner can acquire its fence and complete while the first remains locked.
      await search.rebuild(other);
      expect(read).not.toHaveBeenCalled();
    } finally {
      release();
      await Promise.all([rebuild, refresh]);
    }
    expect(read).toHaveBeenCalledWith(owner, [key]);
    await expect(search.search(owner, 'avocado', 10)).resolves.toHaveLength(1);
  });

  it('rolls back a partial rebuild and excludes or prunes expired rows', async () => {
    current = [row()];
    await search.rebuild(owner);
    current = Array.from({ length: 130 }, (_, index) => row({ messageId: `new-${index}` }));
    scanFails = true;
    await expect(search.rebuild(owner)).rejects.toThrow('primary scan interrupted');
    expect(await stored()).toEqual([expect.objectContaining({ message_id: key.messageId })]);
    scanFails = false;
    current = [row({ expiresAt: Date.now() - 1000 })];
    await search.rebuild(owner);
    expect(await stored()).toEqual([]);
    current = [row()];
    await search.rebuild(owner);
    // Expire the indexed row while the source is still current to exercise the rank guard.
    await provision.query(`UPDATE ${table} SET expires_at = statement_timestamp()`);
    await expect(search.search(owner, 'apple', 10)).resolves.toEqual([]);
    await search.prune(other);
    expect(await stored()).toHaveLength(1);
    await search.prune(owner);
    expect(await stored()).toEqual([]);
    await search.rebuild(owner);
    await expect(search.search(owner, 'apple', 10)).resolves.toHaveLength(1);
  });
});
