import net from 'node:net';
import mongoose from 'mongoose';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import { createIndexGate, createOptionalIndexGate, createStartupIndexGate } from '~/utils/gate';
import { eraseChannelPersistenceForUser, resolveChannelErasureConfig } from './channelErasure';
import { createMongoCheckpointRepository, listCheckpointIndexes } from '~/checkpoints/mongo';
import { createMCPAuthorizationFenceRetryStorage } from './mcpAuthorizationFenceRetry';
import { collectionIndex, findMissingIndexes, settleIndexes } from '~/utils/retry';
import { createOpenIDRefreshFlightMethods } from './openidRefreshFlight';
import { createRefreshTokenBridgeMethods } from './refreshTokenBridge';
import { createAgentTriggerDeliveryMethods } from './triggerDelivery';
import { CLAIM_INDEX, CLAIM_INDEX_OPTIONS } from '~/schema/share';
import { createGenerationFenceStorage } from './generationFence';
import { createRestoreAdmissionStore } from './restoreAdmission';
import { createCodeEnvironmentMethods } from './codeEnvironment';
import { createChatPublicationMethods } from './chatPublication';
import { createExhibitConsentMethods } from './exhibit/consent';
import { setupCheckpointIndexes } from '~/checkpoints/indexes';
import { createAgentQueuedTurnMethods } from './queuedTurn';
import { createResourceLockMethods } from './resourceLock';
import { createChannelIndexGate } from './channelIndexes';
import { createChatProjectMethods } from './chatProject';
import { createBrowserSetupStore } from './browserSetup';
import { createRunStorageMethods } from './runStorage';
import { tenantStorage } from '~/config/tenantContext';
import { createMCPServerMethods } from './mcpServer';
import { deletionJournal } from './deletionJournal';
import { playgroundStage } from './playgroundStage';
import { createAclEntryMethods } from './aclEntry';
import { createResponseStorage } from './response';
import { createScheduleMethods } from './schedule';
import { createAuditLogMethods } from './auditLog';
import { createSessionMethods } from './session';
import { createPasskeyMethods } from './passkey';
import { createHandoffStore } from './handoff';
import { createShareMethods } from './share';
import { createTokenMethods } from './token';
import { createModels } from '~/models';
import logger from '~/config/winston';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let mongoServer: MongoMemoryServer;

const userId = new mongoose.Types.ObjectId().toString();
const later = () => new Date(Date.now() + 60_000);
const entry = {
  action: 'grant.assigned',
  actor: { type: 'user', id: userId, name: 'Admin' },
  target: { type: 'role', id: 'ADMIN', name: 'ADMIN' },
  metadata: { capability: 'manage:users' },
} as const;
const config = { type: 'sse', url: 'https://mcp.example.com/sse', title: 'Search' } as const;

const mcpServers = () =>
  createMCPServerMethods(mongoose, {
    getSoleOwnedResourceIds: createAclEntryMethods(mongoose).getSoleOwnedResourceIds,
  });
const storedServer = () =>
  mongoose.models.MCPServer.create({
    serverName: 'search',
    normalizedServerName: 'search',
    config,
    author: userId,
  });
/** Reservations as a database without the unique index can hold them. */
const reserve = (...rows: Array<{ name: string; tenantId?: string | null }>) =>
  mongoose.models.MCPName.collection.insertMany(rows.map((row) => ({ ...row })));
const reservations = async () =>
  (await mongoose.models.MCPName.collection.find().toArray())
    .map(({ name, tenantId }) => `${tenantId ?? '-'}/${name}`)
    .sort();
const missingIndexes = async () => (await mongoose.models.MCPName.diffIndexes()).toCreate;

/** An account deletion removes its servers with `deleteMCPServersWithAcl`. */
const deletions: Array<[string, (id: string) => Promise<unknown>]> = [
  ['a server deletion', () => mcpServers().deleteMCPServer('search')],
  ['an account deletion', (id) => mcpServers().deleteMCPServersWithAcl([id])],
];

type Call = () => Promise<unknown>;

/** Each caller that writes behind an index gate, built fresh so no earlier readiness is cached. */
const callers: Array<[string, string, () => Call | Promise<Call>]> = [
  [
    'createSession',
    'Session',
    () => {
      const methods = createSessionMethods(mongoose);
      return () => methods.createSession(userId);
    },
  ],
  [
    'replaceTokenIfCurrent',
    'Token',
    () => {
      const methods = createTokenMethods(mongoose);
      return () =>
        methods.replaceTokenIfCurrent('scope', null, { userId, token: 'token', expiresIn: 60 });
    },
  ],
  [
    'createPasskey',
    'Passkey',
    () => {
      const methods = createPasskeyMethods(mongoose);
      return () =>
        methods.createPasskey({
          user: userId,
          credentialId: 'credential',
          publicKey: Buffer.from([1]),
          counter: 0,
          transports: ['internal'],
          deviceType: 'multiDevice',
          backedUp: true,
          name: 'This device',
        });
    },
  ],
  [
    'upsertRefreshTokenBridge',
    'RefreshTokenBridge',
    () => {
      const methods = createRefreshTokenBridgeMethods(mongoose);
      return () =>
        methods.upsertRefreshTokenBridge({
          oldRefreshTokenHash: 'old',
          encryptedNewRefreshToken: 'new',
          userId,
          expiresAt: later(),
        });
    },
  ],
  [
    'acquireOpenIDRefreshFlight',
    'OpenIDRefreshFlight',
    () => {
      const methods = createOpenIDRefreshFlightMethods(mongoose);
      return () =>
        methods.acquireOpenIDRefreshFlight({
          key: 'flight',
          ownerId: 'owner',
          lockExpiresAt: later(),
          expiresAt: later(),
        });
    },
  ],
  [
    'recordAuditEntry',
    'AuditLog',
    () => {
      const methods = createAuditLogMethods(mongoose);
      return () => methods.recordAuditEntry(entry, { failClosed: true });
    },
  ],
  [
    'recordAuditEntries',
    'AuditLog',
    () => {
      const methods = createAuditLogMethods(mongoose);
      return () => methods.recordAuditEntries([entry]);
    },
  ],
  [
    'reserve',
    'StoredResponse',
    () => {
      const storage = createResponseStorage(mongoose);
      return () =>
        storage.reserve({
          userId,
          responseId: 'resp_one',
          requestKey: 'request',
          fingerprint: 'fingerprint',
          agentId: 'agent',
          requestJSON: '{}',
          conversationId: 'conversation',
          parentMessageId: 'root',
        });
    },
  ],
  [
    'reserveSetupEnvironment',
    'CodeEnvironment',
    () => {
      const methods = createCodeEnvironmentMethods(mongoose);
      return () =>
        methods.reserveSetupEnvironment({
          setupAttemptId: 'attempt',
          requestHash: 'hash',
          ownerId: userId,
          environmentId: 'environment',
          name: 'Workspace',
          type: 'attached',
          baseURL: 'https://code.example.com',
          controlPlaneId: 'plane',
        });
    },
  ],
  [
    'createChatProject with a cap',
    'ChatProject',
    () => {
      const methods = createChatProjectMethods(mongoose);
      return () => methods.createChatProject(userId, { name: 'Notes' }, { maxProjectsPerUser: 3 });
    },
  ],
  [
    'createMCPServer',
    'MCPName',
    () => {
      const methods = mcpServers();
      return () => methods.createMCPServer({ config, author: userId });
    },
  ],
  [
    'saveArtifactConsent',
    'ArtifactConsent',
    () => {
      const methods = createExhibitConsentMethods(mongoose);
      return () =>
        methods.saveArtifactConsent({
          artifactId: 'artifact',
          user: userId,
          answers: [{ page: 'page', expiresAt: later(), calls: [] }],
          revision: null,
        });
    },
  ],
];

const raw = (name: string) => mongoose.connection.collection(name);
const publications = () => raw('chatpublicationrepairs');
const reservePublication = () =>
  createChatPublicationMethods(mongoose).reserveChatPublication(userId, 'conversation', false, 1);

/** A ticket its writer left behind, on a collection that has no index yet. */
async function abandonPublication() {
  await reservePublication();
  await publications().updateMany({}, { $set: { checkAfter: new Date(0) } });
  await publications().dropIndexes();
}

const journal = () =>
  deletionJournal(mongoose, { user: userId, conversationId: 'conversation' }, null);
const owner = { userId, tenantId: 'tenant' };

function browserSession() {
  const requestCanonical = JSON.stringify({ machineName: 'Machine' });
  return {
    attemptId: 'attempt',
    requestCanonical,
    requestHash: createHash('sha256').update(requestCanonical).digest('hex'),
    createdAt: new Date().toISOString(),
    expiresAt: later().toISOString(),
    verificationCode: 'ABCD-1234',
    workerId: 'worker',
    status: 'pending' as const,
    revision: 0,
  };
}

interface RawCaller {
  collection: string;
  /** Index names in the order their builds start. */
  indexes: string[];
  arrange: () => Promise<unknown>;
  /** Returns a call on fresh methods, which resolves with what shows the work was done. */
  create: () => () => Promise<unknown>;
  done: unknown;
}

/** Each caller that goes on without its raw collection index. None of these indexes is unique. */
const rawCallers: Array<[string, RawCaller]> = [
  [
    'reserveChatPublication',
    {
      collection: 'chatpublicationrepairs',
      indexes: ['checkAfter_1'],
      arrange: async () => undefined,
      create: () => {
        const methods = createChatPublicationMethods(mongoose);
        return async () => {
          await methods.reserveChatPublication(userId, 'conversation', false, 1);
          return (await publications().countDocuments()) > 0;
        };
      },
      done: true,
    },
  ],
  [
    'repairChatPublications',
    {
      collection: 'chatpublicationrepairs',
      indexes: ['checkAfter_1', 'recheckAt_1', 'user_1_conversationId_1'],
      arrange: abandonPublication,
      create: () => {
        const methods = createChatPublicationMethods(mongoose);
        return async () => {
          await methods.repairChatPublications(1);
          return publications().countDocuments();
        };
      },
      done: 0,
    },
  ],
  [
    'the fence replay list',
    {
      collection: 'mcp_authorization_fence_retries',
      indexes: ['updatedAt_1'],
      arrange: () =>
        createMCPAuthorizationFenceRetryStorage(mongoose).upsert({
          scope: { userId, serverName: 'search' },
          version: 'one',
          now: new Date(),
        }),
      create: () => {
        const storage = createMCPAuthorizationFenceRetryStorage(mongoose);
        return async () => (await storage.list(10)).map(({ version }) => version);
      },
      done: ['one'],
    },
  ],
  [
    'the generation lane advance',
    {
      collection: 'generationWriteFences',
      indexes: ['expiredAt_1'],
      arrange: async () => undefined,
      create: () => {
        const fence = createGenerationFenceStorage(mongoose);
        const scope = { user: userId, conversationId: 'conversation' };
        let epoch = 0;
        return () => fence.advance(scope, ++epoch);
      },
      done: true,
    },
  ],
  [
    'expiring a deletion journal',
    {
      collection: 'messageDeletionJournal',
      indexes: ['expiredAt_1'],
      arrange: async () => undefined,
      create: () => {
        const entries = journal();
        let marked = 0;
        return async () => {
          const id = `message-${++marked}`;
          await entries.mark(id, 'parent', new mongoose.Types.ObjectId());
          await entries.expire(later());
          return (await entries.read(id))?.expiredAt != null;
        };
      },
      done: true,
    },
  ],
  [
    'preparing a playground turn',
    {
      collection: 'playgroundStaging',
      indexes: ['deadline_1', 'checkAt_1'],
      arrange: async () => undefined,
      create: () => {
        /** Readiness is kept per connection, which outlives a reconnect. */
        const connection = mongoose.connection.useDb(mongoose.connection.name, { useCache: false });
        const stage = playgroundStage(connection);
        const scope = { user: userId, conversationId: 'conversation' };
        return async () => {
          const operation = await stage.prepare(scope, {
            action: 'insert',
            target: 'target',
            requestId: 'request',
            base: null,
            messageId: 'message',
            rowId: new mongoose.Types.ObjectId(),
            role: 'user',
            text: 'question',
            tokenCount: 1,
          });
          return (await stage.read(scope, operation))?.text;
        };
      },
      done: 'question',
    },
  ],
  [
    'starting a browser setup',
    {
      collection: 'browser_setup_sessions',
      indexes: ['deleteAfter_1'],
      arrange: async () => undefined,
      create: () => {
        const store = createBrowserSetupStore(mongoose);
        const session = browserSession();
        return async () => {
          const { status } = await store.start({
            session,
            ipHash: createHash('sha256').update('peer').digest('hex'),
            now: Date.now(),
            limits: { global: 4, perIp: 2, windowMs: 60_000 },
          });
          return status;
        };
      },
      done: 'created',
    },
  ],
  [
    'listing browser setups to reconcile',
    {
      collection: 'browser_setup_sessions',
      indexes: ['deleteAfter_1', 'reconciledAt_1_expiresAt_1__id_1'],
      arrange: async () => undefined,
      create: () => {
        const store = createBrowserSetupStore(mongoose);
        return () => store.listReconcile(1);
      },
      done: [],
    },
  ],
  [
    'issuing a handoff proposal',
    {
      collection: 'session_handoffs',
      indexes: ['intent.expiresAt_1'],
      arrange: async () => undefined,
      create: () => {
        let store: Awaited<ReturnType<typeof createHandoffStore>> | undefined;
        return () =>
          tenantStorage.run(owner, async () => {
            store ??= await createHandoffStore(mongoose.connection.db!);
            const { id } = await store.issue(owner, {
              selection: {
                conversationId: 'source',
                anchor: 'tip',
                lineage: ['tip'],
                transcript: 'a'.repeat(64),
              },
              targetAgent: 'target',
              inputDigest: 'digest',
              expiresAt: later(),
            });
            return (await store.read(owner, id))?.intent.targetAgent;
          });
      },
      done: 'target',
    },
  ],
];

const indexNames = async (collection: string) =>
  (await raw(collection).indexes()).map(({ name }) => name);

/** The driver method every raw collection build reaches. */
const stallBuilds = () =>
  jest
    .spyOn(mongoose.mongo.Collection.prototype, 'createIndex')
    .mockReturnValue(new Promise<never>(() => undefined));

/** A caller may start a build without waiting for it, so this waits for the index to appear. */
async function built(collection: string, indexes: string[]) {
  const deadline = Date.now.bind(Date);
  const until = deadline() + 5000;
  const missing = async () => {
    const names = await indexNames(collection);
    return indexes.filter((index) => !names.includes(index));
  };
  while ((await missing()).length > 0 && deadline() < until) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(await missing()).toEqual([]);
}

/** Runs out the wait once the caller is at the gate, which a read before it delays. */
async function expireWait(init: jest.SpyInstance, builds = 1) {
  while (init.mock.calls.length < builds) {
    await jest.advanceTimersByTimeAsync(0);
    await new Promise((resolve) => setImmediate(resolve));
  }
  await jest.advanceTimersByTimeAsync(10_000);
}

beforeAll(async () => {
  process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET ?? 'refresh-secret';
  mongoServer = await MongoMemoryServer.create();
  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);
  await mongoose.connect(mongoServer.getUri());
  Object.assign(mongoose.models, createModels(mongoose));
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  jest.mocked(logger.warn).mockClear();
  await mongoose.connection.dropDatabase();
  /** Some readiness is kept per database handle, so each test connects anew. */
  await mongoose.disconnect();
  await mongoose.connect(mongoServer.getUri());
});

afterEach(() => {
  jest.useRealTimers();
});

describe('index build wait', () => {
  it.each(callers)(
    '@scenario:index-wait %s fails without writing while init() never settles, then recovers',
    async (_name, modelName, create) => {
      const model = mongoose.models[modelName];
      /** Mongoose returns the same memoized promise from every init() call. */
      const init = jest.spyOn(model, 'init').mockReturnValue(new Promise<never>(() => undefined));
      const call = await create();
      /** The driver needs real timers, so they are faked only while the caller waits. */
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      await Promise.all([expect(call()).rejects.toThrow(), expireWait(init)]);
      jest.useRealTimers();
      expect(await model.countDocuments()).toBe(0);

      const now = Date.now.bind(Date);
      jest.spyOn(Date, 'now').mockImplementation(() => now() + 10_000);
      await call();
      expect(await model.countDocuments()).toBe(1);
      expect((await model.diffIndexes()).toCreate).toEqual([]);
    },
  );

  it.each(rawCallers)(
    '@scenario:index-wait %s goes on when its index build never settles, then builds it',
    async (_name, { collection, indexes, arrange, create, done }) => {
      await arrange();
      /** A raw collection has no init() to stall, so its build stands in. */
      const build = stallBuilds();
      const call = create();
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      const expire = async () => {
        for (let started = 1; started <= indexes.length; started += 1) {
          await expireWait(build, started);
        }
        jest.useRealTimers();
      };
      const [result] = await Promise.all([call(), expire()]);
      expect(result).toEqual(done);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/not ready within/));

      build.mockRestore();
      /** Each build above started on the faked clock, so go well past all of their deadlines. */
      const now = Date.now.bind(Date);
      jest.spyOn(Date, 'now').mockImplementation(() => now() + 60_000);
      await call();
      await built(collection, indexes);
    },
  );

  it.each(rawCallers)(
    '@scenario:index-wait %s goes on when its index cannot be built',
    async (_name, { arrange, create, done }) => {
      await arrange();
      const build = jest
        .spyOn(mongoose.mongo.Collection.prototype, 'createIndex')
        .mockRejectedValue(new Error('not authorized to create indexes'));

      await expect(create()()).resolves.toEqual(done);

      expect(build).toHaveBeenCalled();
    },
  );

  it('@scenario:index-wait builds a ticket index when the other one cannot be built', async () => {
    /** A connection of its own, since readiness is kept per database handle. */
    const own = await new mongoose.Mongoose().connect(mongoServer.getUri());
    await publications().createIndex({ recheckAt: 1 }, { name: 'conflict' });

    await createChatPublicationMethods(own).repairChatPublications(1);
    await own.disconnect();

    expect(await indexNames('chatpublicationrepairs')).toContain('user_1_conversationId_1');
  });

  it('builds each raw collection index once on a cold start', async () => {
    const methods = createChatPublicationMethods(mongoose);
    const fence = createMCPAuthorizationFenceRetryStorage(mongoose);
    const builds = ['chatpublicationrepairs', 'mcp_authorization_fence_retries'].map((name) => {
      const collection = raw(name);
      const createIndex = collection.createIndex.bind(collection);
      return jest
        .spyOn(collection, 'createIndex')
        .mockImplementation((keys, options) => createIndex(keys, options));
    });
    const reserve = () => methods.reserveChatPublication(userId, 'conversation', false, 1);

    await Promise.all([reserve(), reserve(), fence.list(1), fence.list(1)]);
    await Promise.all([reserve(), fence.list(1)]);

    expect(builds.map((build) => build.mock.calls.length)).toEqual([1, 1]);
  });

  it('builds the name reservation index before the first server, with automatic indexing off', async () => {
    await mcpServers().createMCPServer({ config, author: userId });

    expect((await mongoose.models.MCPName.diffIndexes()).toCreate).toEqual([]);
  });

  it.each(deletions)(
    '%s goes ahead and reserves the name when its index is not ready in time',
    async (_name, remove) => {
      const server = await storedServer();
      const init = jest
        .spyOn(mongoose.models.MCPName, 'init')
        .mockReturnValue(new Promise<never>(() => undefined));
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      /** The deletion goes on after the wait, on a driver that needs real timers again. */
      await Promise.all([
        remove(server._id.toString()),
        expireWait(init).then(() => jest.useRealTimers()),
      ]);

      expect(await mongoose.models.MCPServer.countDocuments()).toBe(0);
      expect(await reservations()).toEqual(['-/search']);
      expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/mcpnames.*not ready/));
    },
  );

  it.each(deletions)(
    '%s goes ahead and reserves the name when its index cannot be built',
    async (_name, remove) => {
      const server = await storedServer();
      await mongoose.models.MCPName.collection.createIndex({ name: 1, tenantId: 1 });

      await remove(server._id.toString());

      expect(await mongoose.models.MCPServer.countDocuments()).toBe(0);
      expect(await reservations()).toEqual(['-/search']);
      expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/mcpnames.*index/));
    },
  );

  it.each(deletions)('%s goes ahead over duplicate reservations', async (_name, remove) => {
    const server = await storedServer();
    await reserve({ name: 'search' }, { name: 'search' });

    await remove(server._id.toString());

    expect(await mongoose.models.MCPServer.countDocuments()).toBe(0);
    expect(await reservations()).toEqual(['-/search']);
    expect(await missingIndexes()).toEqual([]);
  });

  it('removes duplicate reservations of every tenant once, then creates, on two servers at once', async () => {
    await reserve(
      { name: 'search' },
      { name: 'search', tenantId: null },
      { name: 'search', tenantId: 'other' },
      { name: 'search', tenantId: 'other' },
    );
    const create = () => mcpServers().createMCPServer({ config, author: userId });

    const created = await tenantStorage.run({ tenantId: 'own' }, () =>
      Promise.all([create(), create()]),
    );

    expect(new Set(created.map((server) => server.serverName)).size).toBe(2);
    expect(await reservations()).toEqual(
      ['-/search', 'other/search', ...created.map((server) => `own/${server.serverName}`)].sort(),
    );
    expect(await missingIndexes()).toEqual([]);
  });

  it('refuses a new server while the name index cannot be built', async () => {
    await mongoose.models.MCPName.collection.createIndex({ name: 1, tenantId: 1 });

    await expect(mcpServers().createMCPServer({ config, author: userId })).rejects.toThrow('index');

    expect(await mongoose.models.MCPServer.countDocuments()).toBe(0);
  });

  it('shares one build between the callers of a cold start', async () => {
    let builds = 0;
    const ready = createIndexGate(() => ({
      modelName: 'Cold',
      createIndexes: async () => {
        builds += 1;
      },
    }));

    await Promise.all([ready(), ready()]);
    await ready();

    expect(builds).toBe(1);
  });

  it('refuses a set of models after one wait, then builds past the one that never settled', async () => {
    jest.useFakeTimers();
    const built = new Set<string>();
    const ready = createChannelIndexGate(() => [
      { modelName: 'First', createIndexes: async () => built.add('First') },
      {
        modelName: 'Second',
        init: () => new Promise<never>(() => undefined),
        createIndexes: async () => built.add('Second'),
      },
    ]);

    await Promise.all([
      expect(ready()).rejects.toThrow('First, Second'),
      jest.advanceTimersByTimeAsync(10_000),
    ]);
    await ready();

    expect([...built]).toEqual(['First', 'Second']);
  });

  it('stops polling for a peer build once its window ends', async () => {
    jest.useFakeTimers();
    const ready = createIndexGate(() => ({
      modelName: 'Busy',
      createIndexes: async () => {
        throw Object.assign(new Error('index build in progress'), { code: 40333 });
      },
    }));

    await Promise.all([expect(ready()).rejects.toThrow(), jest.advanceTimersByTimeAsync(15_000)]);

    expect(jest.getTimerCount()).toBe(0);
  });

  it('@scenario:index-wait hands out no restore admission store without its unique indexes', async () => {
    const database = mongoose.connection.db!;
    const build = stallBuilds();
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    await Promise.all([
      expect(createRestoreAdmissionStore(database)).rejects.toThrow(/not ready within/),
      expireWait(build),
    ]);
    jest.useRealTimers();
    build.mockRestore();

    await createRestoreAdmissionStore(database);

    const unique = (await raw('workspace_restore_admission').indexes()).filter(
      (index) => index.unique,
    );
    expect(unique).toHaveLength(2);
  });

  it('@scenario:index-wait checkpoint setup goes on past builds that never settle, then builds them', async () => {
    const repository = createMongoCheckpointRepository({
      checkpointCollectionName: 'cp',
      checkpointWritesCollectionName: 'writes',
      ttl: 3600,
    });
    const build = stallBuilds();
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const [errors] = await Promise.all([setupCheckpointIndexes(repository), expireWait(build, 4)]);
    /** Cleanup indexes are built in turn, two collections at a time. */
    await Promise.all([
      repository.setupOwnershipIndexes(),
      (async () => {
        for (const started of [6, 8, 10]) await expireWait(build, started);
      })(),
    ]);
    jest.useRealTimers();
    expect(errors).toHaveLength(4);
    errors.forEach((error) => expect(error.message).toMatch(/not ready within/));

    build.mockRestore();
    expect(await setupCheckpointIndexes(repository)).toEqual([]);
    await repository.setupOwnershipIndexes();

    for (const name of ['cp', 'writes']) {
      expect((await indexNames(name)).length).toBe(6);
    }
  });

  it("@scenario:index-wait erases an account's channels when their index is not ready in time", async () => {
    const channels = mongoose.models.AgentChannel;
    await channels.collection.insertOne({
      channelId: 'channel',
      tenantId: 'tenant',
      createdBy: userId,
      agentId: 'agent',
      status: 'active',
    });
    const init = jest.spyOn(channels, 'init').mockReturnValue(new Promise<never>(() => undefined));
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    /** The erasure goes on after the wait, on a driver that needs real timers again. */
    await Promise.all([
      eraseChannelPersistenceForUser(mongoose, owner, resolveChannelErasureConfig()),
      expireWait(init).then(() => jest.useRealTimers()),
    ]);

    expect(await channels.collection.countDocuments()).toBe(0);
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/AgentChannel.*not ready/));
  });

  it('waits past 30s for a healthy startup build, recovers stuck init(), and retries deferred run storage', async () => {
    const Schedule = mongoose.models.Schedule;
    const origSchedule = Schedule.createIndexes.bind(Schedule);
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const wait75s = new Promise<void>((r) => setTimeout(r, 75_000));
    jest.spyOn(Schedule, 'createIndexes').mockImplementation(async () => {
      await wait75s;
      return origSchedule();
    });
    await Promise.all([
      createScheduleMethods(mongoose).ensureScheduleIndexes(),
      (async () => {
        for (let i = 0; i < 9; i++) await jest.advanceTimersByTimeAsync(10_000);
        jest.useRealTimers();
      })(),
    ]);
    expect((await Schedule.diffIndexes()).toCreate).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/Still waiting.*last error:/));

    const stuck = new Promise<never>(() => undefined);
    for (const [name, run] of [
      [
        'AgentTriggerDelivery',
        () => createAgentTriggerDeliveryMethods(mongoose).ensureAgentTriggerDeliveryIndexes(),
      ],
      [
        'AgentQueuedTurn',
        () => createAgentQueuedTurnMethods(mongoose).ensureAgentQueuedTurnIndexes(),
      ],
    ] as const) {
      const init = jest.spyOn(mongoose.models[name], 'init').mockReturnValue(stuck);
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      await Promise.all([run(), expireWait(init).then(() => jest.useRealTimers())]);
      expect((await mongoose.models[name].diffIndexes()).toCreate).toEqual([]);
      init.mockRestore();
    }

    (logger.error as jest.Mock).mockClear();
    const conflict = new mongoose.mongo.MongoServerError({
      code: 40333,
      errmsg: 'index build in progress',
    });
    const origLock = mongoose.models.ResourceLock.createIndexes.bind(mongoose.models.ResourceLock);
    let busy = true;
    jest
      .spyOn(mongoose.models.ResourceLock, 'createIndexes')
      .mockImplementation(async () => (busy ? Promise.reject(conflict) : origLock()));
    const run = createRunStorageMethods(mongoose);
    await run.buildRunStorage();
    expect((await mongoose.models.AuditLog.diffIndexes()).toCreate).toEqual([]);
    busy = false;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && (await run.findMissingRunStorage()).length > 0) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(await run.findMissingRunStorage()).toEqual([]);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('caps in-flight createIndexes at 2 on a held build, filters unfinished share/checkpoint indexes, and falls back on code 238', async () => {
    const replset = await MongoMemoryReplSet.create({
      replSet: { count: 1, args: ['--setParameter', 'enableTestCommands=1'] },
    });
    const rs = new mongoose.Mongoose();
    await rs.connect(replset.getUri(), {
      autoIndex: false,
      autoCreate: false,
      monitorCommands: true,
    });
    createModels(rs);
    const client = rs.connection.getClient();
    const db = rs.connection.db!;
    const admin = db.admin();
    let inFlight = 0;
    let maxInFlight = 0;
    const onStart = (ev: { commandName: string }) => {
      if (ev.commandName === 'createIndexes') {
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
      }
    };
    const onEnd = (ev: { commandName: string }) => {
      if (ev.commandName === 'createIndexes') inFlight = Math.max(0, inFlight - 1);
    };
    client.on('commandStarted', onStart);
    client.on('commandSucceeded', onEnd);
    client.on('commandFailed', onEnd);
    let bgBuild: Promise<unknown> | undefined;
    let cpBuild: Promise<unknown> | undefined;
    try {
      await rs.models.Schedule.collection.insertOne({ scheduleId: 'seed' });
      await admin.command({ configureFailPoint: 'hangAfterStartingIndexBuild', mode: 'alwaysOn' });
      const ensureSchedule = createStartupIndexGate(() => rs.models.Schedule)({ buildWaitMs: 100 });
      await new Promise((r) => setTimeout(r, 2_200));
      await admin.command({ configureFailPoint: 'hangAfterStartingIndexBuild', mode: 'off' });
      await ensureSchedule;
      expect(maxInFlight).toBe(2);

      await rs.models.Conversation.create({
        conversationId: 'share-conv',
        title: 'S',
        user: userId,
        endpoint: 'openAI',
      });
      await rs.models.Message.create({
        messageId: 'share-msg',
        conversationId: 'share-conv',
        user: userId,
        text: 'hi',
        isCreatedByUser: true,
      });
      const SharedLink = rs.models.SharedLink;
      await SharedLink.collection.insertOne({ user: userId, claim: 'seed' });
      await db
        .collection('cp_inprog')
        .insertOne({ thread_id: 't1', checkpoint_ns: 'ns', checkpoint_id: '1' });

      await admin.command({ configureFailPoint: 'hangAfterStartingIndexBuild', mode: 'alwaysOn' });
      bgBuild = SharedLink.collection.createIndex(CLAIM_INDEX, CLAIM_INDEX_OPTIONS);
      const [cpIdx] = listCheckpointIndexes(db, {
        checkpointCollectionName: 'cp_inprog',
        checkpointWritesCollectionName: 'cp_inprog_writes',
      });
      cpBuild = cpIdx.createIndexes();
      await new Promise((r) => setTimeout(r, 300));

      const shares = createShareMethods(rs);
      await expect(shares.createSharedLink(userId, 'share-conv')).rejects.toThrow();
      expect(await SharedLink.countDocuments({ conversationId: 'share-conv' })).toBe(0);
      expect(await findMissingIndexes(cpIdx)).toHaveLength(1);

      const claimModel = collectionIndex(
        'sharedlinks.user_1_claim_1',
        () => SharedLink.collection,
        CLAIM_INDEX,
        CLAIM_INDEX_OPTIONS,
      );
      const spy13 = jest
        .spyOn(SharedLink.collection, 'createIndex')
        .mockRejectedValue(
          new mongoose.mongo.MongoServerError({ code: 13, errmsg: 'not authorized' }),
        );
      await expect(settleIndexes(claimModel)).rejects.toMatchObject({ code: 13 });

      await admin.command({ configureFailPoint: 'hangAfterStartingIndexBuild', mode: 'off' });
      await Promise.all([bgBuild, cpBuild]);
      await expect(settleIndexes(claimModel)).resolves.toBeUndefined();
      expect(await findMissingIndexes(cpIdx)).toEqual([]);
      spy13.mockRestore();
      await expect(shares.createSharedLink(userId, 'share-conv')).resolves.toMatchObject({
        conversationId: 'share-conv',
      });

      const cmdSpy = jest
        .spyOn(db, 'command')
        .mockRejectedValue(
          new mongoose.mongo.MongoServerError({ code: 238, errmsg: 'not implemented' }),
        );
      expect(await findMissingIndexes(cpIdx)).toEqual([]);
      cmdSpy.mockRestore();
    } finally {
      client.off('commandStarted', onStart);
      client.off('commandSucceeded', onEnd);
      client.off('commandFailed', onEnd);
      await admin
        .command({ configureFailPoint: 'hangAfterStartingIndexBuild', mode: 'off' })
        .catch(() => undefined);
      await Promise.allSettled([bgBuild, cpBuild]);
      await rs.disconnect();
      await replset.stop();
    }
  }, 30_000);

  it('continues deferred runStorage retries after a temporary disconnect and reconnect', async () => {
    const target = new URL(mongoServer.getUri());
    const sockets = new Set<net.Socket>();
    let allow = true;
    const proxy = net.createServer((sock) => {
      if (!allow) {
        sock.destroy();
        return;
      }
      const upstream = net.connect(Number(target.port), target.hostname);
      sockets.add(sock);
      sockets.add(upstream);
      sock.pipe(upstream);
      upstream.pipe(sock);
      const clean = () => {
        sockets.delete(sock);
        sockets.delete(upstream);
        sock.destroy();
        upstream.destroy();
      };
      sock.on('error', clean);
      upstream.on('error', clean);
      sock.on('close', clean);
      upstream.on('close', clean);
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const port = (proxy.address() as net.AddressInfo).port;
    const m = new mongoose.Mongoose();
    await m.connect(
      `mongodb://127.0.0.1:${port}/proxy_reconnect?directConnection=true&serverSelectionTimeoutMS=2000&heartbeatFrequencyMS=500`,
      { autoIndex: false, autoCreate: false },
    );
    createModels(m);
    try {
      const conflict = new mongoose.mongo.MongoServerError({
        code: 40333,
        errmsg: 'index build in progress',
      });
      const orig = m.models.ResourceLock.createIndexes.bind(m.models.ResourceLock);
      let fail = true;
      jest
        .spyOn(m.models.ResourceLock, 'createIndexes')
        .mockImplementation(async () => (fail ? Promise.reject(conflict) : orig()));
      const run = createRunStorageMethods(m);
      await run.buildRunStorage();

      const disconnected = new Promise<void>((r) => m.connection.once('disconnected', r));
      allow = false;
      for (const s of sockets) s.destroy();
      await disconnected;
      expect(m.connection.readyState).toBe(0);

      await new Promise((r) => setTimeout(r, 250));
      fail = false;
      allow = true;
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (m.connection.readyState === 1 && (await run.findMissingRunStorage()).length === 0) {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(await run.findMissingRunStorage()).toEqual([]);
    } finally {
      allow = true;
      for (const s of sockets) s.destroy();
      await m.disconnect().catch(() => undefined);
      await new Promise<void>((r) => proxy.close(() => r()));
    }
  }, 30_000);

  it('accepts changed checkpoint TTL and default collection collation while rejecting sparse/hidden indexes', async () => {
    const run = createRunStorageMethods(mongoose);
    const cp = {
      ttl: 3600,
      checkpointCollectionName: 'cp_ttl',
      checkpointWritesCollectionName: 'cp_ttl_writes',
    };
    await run.buildRunStorage({ ...cp, ttl: 7200 });
    expect(await run.findMissingRunStorage(cp)).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/expireAfterSeconds=7200/));

    const db = mongoose.connection.db!;
    await db.createCollection('collated_things', { collation: { locale: 'en', strength: 2 } });
    const collated = db.collection('collated_things');
    await collated.createIndex({ name: 1 }, { unique: true });
    expect(
      await findMissingIndexes(
        collectionIndex('collated.name', () => collated, { name: 1 }, { unique: true }),
      ),
    ).toEqual([]);

    const col = raw('strict_missing_check');
    const unique = collectionIndex('strict.k', () => col, { k: 1 }, { unique: true });
    await col.createIndex({ k: 1 }, { unique: true, sparse: true });
    expect(await findMissingIndexes(unique)).toEqual(['{"k":1}']);
    await col.dropIndexes();
    await col.createIndex({ k: 1 }, { unique: true, hidden: true });
    expect(await findMissingIndexes(unique)).toEqual(['{"k":1}']);

    await mongoose.models.Session.createIndexes();
    const spy13 = jest
      .spyOn(mongoose.models.Session.collection, 'createIndex')
      .mockRejectedValue(
        new mongoose.mongo.MongoServerError({ code: 13, errmsg: 'not authorized' }),
      );
    await expect(createSessionMethods(mongoose).createSession(userId)).resolves.toHaveProperty(
      'session',
    );
    spy13.mockRestore();

    await mongoose.models.ResourceLock.collection.dropIndexes();
    await mongoose.models.ResourceLock.collection.createIndex(
      { key: 1 },
      { unique: true, name: 'alt_key' },
    );
    await mongoose.models.ResourceLock.collection.createIndex(
      { expiresAt: 1 },
      { expireAfterSeconds: 0, name: 'alt_exp' },
    );
    await expect(
      createResourceLockMethods(mongoose).acquireResourceLock({
        key: 'k',
        ownerId: 'o',
        ttlMs: 10_000,
      }),
    ).resolves.toBe(true);
  });

  it('reuses channel erasure gate, preserves late gate success, and avoids audit E11000 retry loop', async () => {
    const channels = mongoose.models.AgentChannel;
    const init = jest.spyOn(channels, 'init').mockReturnValue(new Promise<never>(() => undefined));
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    await Promise.all([
      eraseChannelPersistenceForUser(mongoose, owner, resolveChannelErasureConfig()),
      expireWait(init).then(() => jest.useRealTimers()),
    ]);
    await eraseChannelPersistenceForUser(mongoose, owner, resolveChannelErasureConfig());
    expect((await channels.diffIndexes()).toCreate).toEqual([]);

    let resolveSlow!: () => void;
    let builds = 0;
    const gate = createIndexGate(() => ({
      modelName: 'Late',
      createIndexes: () => {
        builds += 1;
        if (builds === 1) return new Promise<void>((r) => (resolveSlow = r));
        return Promise.reject(new Error(builds === 2 ? 'transient' : 'unexpected rebuild'));
      },
    }));
    jest.useFakeTimers();
    await Promise.all([
      expect(gate({ waitMs: 50, buildWaitMs: 50 })).rejects.toThrow(),
      jest.advanceTimersByTimeAsync(50),
    ]);
    await expect(gate({ waitMs: 50, buildWaitMs: 50 })).rejects.toThrow('transient');
    resolveSlow();
    jest.useRealTimers();
    await new Promise((r) => setImmediate(r));
    await expect(gate({ waitMs: 50, buildWaitMs: 50 })).resolves.toBeUndefined();

    let reads = 0;
    await expect(
      createOptionalIndexGate(() => {
        if (++reads > 1) throw new Error('disconnected');
        return { modelName: 'Opt', createIndexes: () => Promise.reject(new Error('failed')) };
      })(),
    ).resolves.toBeUndefined();

    await mongoose.models.AuditLog.collection.insertMany([
      { chainKey: 'platform', seq: 1, hash: 'a'.repeat(64) },
      { chainKey: 'platform', seq: 1, hash: 'b'.repeat(64) },
    ]);
    let auditAttempts = 0;
    const origAudit = mongoose.models.AuditLog.createIndexes.bind(mongoose.models.AuditLog);
    jest
      .spyOn(mongoose.models.AuditLog, 'createIndexes')
      .mockImplementation(() =>
        ++auditAttempts > 1 ? Promise.reject(new Error('retried')) : origAudit(),
      );
    await expect(
      createAuditLogMethods(mongoose).recordAuditEntry(entry, { failClosed: true }),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('retries real mongodb pool-cleared errors and runs deferred runStorage retries sequentially until close', async () => {
    const { PoolClearedError, PoolClearedOnNetworkError, PoolClosedError } = createRequire(
      __filename,
    )('mongodb/lib/cmap/errors') as {
      PoolClearedError: new (pool: { address: string }) => Error;
      PoolClearedOnNetworkError: new (pool: { address: string }) => Error;
      PoolClosedError: new (pool: { address: string }) => Error;
    };
    const pool = { address: '127.0.0.1:27017' };
    const Schedule = mongoose.models.Schedule;
    const origSchedule = Schedule.createIndexes.bind(Schedule);
    const errors: Error[] = [new PoolClearedOnNetworkError(pool), new PoolClearedError(pool)];
    const spy = jest
      .spyOn(Schedule, 'createIndexes')
      .mockImplementation(async () =>
        errors.length > 0 ? Promise.reject(errors.shift()) : origSchedule(),
      );
    await createStartupIndexGate(() => Schedule)({ buildWaitMs: 100 });
    expect((await Schedule.diffIndexes()).toCreate).toEqual([]);
    spy.mockRestore();

    const closedGate = createStartupIndexGate(() => ({
      modelName: 'ClosedPool',
      createIndexes: () => Promise.reject(new PoolClosedError(pool)),
    }));
    await expect(closedGate({ buildWaitMs: 100 })).rejects.toThrow(/closed connection pool/i);

    const conflict = new mongoose.mongo.MongoServerError({
      code: 40333,
      errmsg: 'index build in progress',
    });
    const origLock = mongoose.models.ResourceLock.createIndexes.bind(mongoose.models.ResourceLock);
    const origAudit = mongoose.models.AuditLog.createIndexes.bind(mongoose.models.AuditLog);
    let initialPass = true;
    let active = 0;
    let maxConcurrent = 0;
    const wrap = (orig: () => Promise<void>) => async () => {
      if (initialPass) throw conflict;
      active += 1;
      if (active > maxConcurrent) maxConcurrent = active;
      try {
        await new Promise((r) => setTimeout(r, 60));
        await orig();
      } finally {
        active -= 1;
      }
    };
    jest.spyOn(mongoose.models.ResourceLock, 'createIndexes').mockImplementation(wrap(origLock));
    jest.spyOn(mongoose.models.AuditLog, 'createIndexes').mockImplementation(wrap(origAudit));
    const run = createRunStorageMethods(mongoose);
    await run.buildRunStorage();
    initialPass = false;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && (await run.findMissingRunStorage()).length > 0) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(await run.findMissingRunStorage()).toEqual([]);
    expect(maxConcurrent).toBe(1);

    const m = new mongoose.Mongoose();
    await m.connect(mongoServer.getUri('close_stops_loop'), {
      autoIndex: false,
      autoCreate: false,
    });
    createModels(m);
    let secondRetried = false;
    jest.spyOn(m.models.ResourceLock, 'createIndexes').mockRejectedValue(conflict);
    let auditCalls = 0;
    jest.spyOn(m.models.AuditLog, 'createIndexes').mockImplementation(async () => {
      if (++auditCalls > 1) secondRetried = true;
      throw conflict;
    });
    await createRunStorageMethods(m).buildRunStorage();
    await m.disconnect();
    await new Promise((r) => setTimeout(r, 300));
    expect(secondRetried).toBe(false);
  });

  it('retries code 13 when existing-index verification fails transiently, but fails permanently when refused', async () => {
    const Schedule = mongoose.models.Schedule;
    await Schedule.createIndexes();
    const unauth = new mongoose.mongo.MongoServerError({ code: 13, errmsg: 'not authorized' });
    const createSpy = jest.spyOn(Schedule, 'createIndexes').mockRejectedValue(unauth);

    const db = mongoose.connection.db!;
    const origCmd = db.command.bind(db);
    let checks = 0;
    const cmdSpy = jest.spyOn(db, 'command').mockImplementation(async (cmd, ...rest) => {
      if ('listIndexes' in cmd && ++checks === 1) {
        throw new mongoose.mongo.MongoNetworkError('transient verification error');
      }
      return origCmd(cmd, ...rest);
    });
    await expect(
      createStartupIndexGate(() => Schedule)({ buildWaitMs: 100 }),
    ).resolves.toBeUndefined();
    expect(checks).toBeGreaterThanOrEqual(2);
    cmdSpy.mockRestore();

    createSpy.mockClear();
    const refusedCheck = new mongoose.mongo.MongoServerError({
      code: 13,
      errmsg: 'not authorized to listIndexes',
    });
    jest.spyOn(db, 'command').mockRejectedValue(refusedCheck);
    await expect(createStartupIndexGate(() => Schedule)({ buildWaitMs: 100 })).rejects.toBe(unauth);
    expect(createSpy).toHaveBeenCalledTimes(1);
  });
});
