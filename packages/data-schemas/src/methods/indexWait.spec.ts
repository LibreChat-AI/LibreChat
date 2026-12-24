import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMCPAuthorizationFenceRetryStorage } from './mcpAuthorizationFenceRetry';
import { createOpenIDRefreshFlightMethods } from './openidRefreshFlight';
import { createRefreshTokenBridgeMethods } from './refreshTokenBridge';
import { createCodeEnvironmentMethods } from './codeEnvironment';
import { createChatPublicationMethods } from './chatPublication';
import { createExhibitConsentMethods } from './exhibit/consent';
import { createChannelIndexGate } from './channelIndexes';
import { createChatProjectMethods } from './chatProject';
import { tenantStorage } from '~/config/tenantContext';
import { createMCPServerMethods } from './mcpServer';
import { createAclEntryMethods } from './aclEntry';
import { createResponseStorage } from './response';
import { createAuditLogMethods } from './auditLog';
import { createSessionMethods } from './session';
import { createPasskeyMethods } from './passkey';
import { createIndexGate } from '~/utils/gate';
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

interface RawCaller {
  collection: string;
  /** Index names in the order their builds start. */
  indexes: string[];
  arrange: () => Promise<unknown>;
  /** Returns a call on fresh methods, which resolves with what shows the work was done. */
  create: () => () => Promise<unknown>;
  done: unknown;
}

/** Each caller of an index build on a raw collection. None of these indexes is unique. */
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
];

const indexNames = async (collection: string) =>
  (await raw(collection).indexes()).map(({ name }) => name);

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
      const build = jest
        .spyOn(raw(collection), 'createIndex')
        .mockReturnValue(new Promise<never>(() => undefined));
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
      expect(await indexNames(collection)).toEqual(expect.arrayContaining(indexes));
    },
  );

  it.each(rawCallers)(
    '@scenario:index-wait %s goes on when its index cannot be built',
    async (_name, { collection, arrange, create, done }) => {
      await arrange();
      const build = jest
        .spyOn(raw(collection), 'createIndex')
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
});
