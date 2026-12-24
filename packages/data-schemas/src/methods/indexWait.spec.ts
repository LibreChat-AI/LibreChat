import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createOpenIDRefreshFlightMethods } from './openidRefreshFlight';
import { createRefreshTokenBridgeMethods } from './refreshTokenBridge';
import { createCodeEnvironmentMethods } from './codeEnvironment';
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

/** Runs out the wait once the caller is at the gate, which a read before it delays. */
async function expireWait(init: jest.SpyInstance) {
  while (init.mock.calls.length === 0) {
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

beforeEach(() => mongoose.connection.dropDatabase());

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
