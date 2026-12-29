import { Keyv } from 'keyv';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ResourceType, PrincipalType } from 'librechat-data-provider';
import {
  createPostgresFavoriteBackend,
  createPostgresDatabase,
  migratePostgres,
  importFavorites,
  createModels,
  createMethods,
  tenantStorage,
  createSkillDeletionPersistenceAdapter,
  createConnections,
  createIntegrationAccounts,
  createSubscriptions,
  logger,
} from '@librechat/data-schemas';
import type { PostgresDatabase } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { CheckpointDeletion } from '~/agents/checkpoints/deletion';
import type { UserErasureDeps, MCPOAuthErasureHooks } from './erasure';
import type { MCPOAuthTokens } from '~/mcp/oauth/types';
import type { ErasureFile } from './resolver';
import {
  deleteUserMCPServers,
  eraseUserData,
  eraseAccountData,
  cancelUserDataDeletion,
  createUserDeletionAttempt,
} from './erasure';
import { autoMigrateLegacyLink, deleteAllSharedLinksWithCleanup } from '~/shared-links/service';
import { MCPOAuthHandler, MCPTokenStorage, getMCPOAuthLeaseId } from '~/mcp/oauth';
import { createDeleteFileWithSecondaryStorage } from '../files/storage';
import { createSkillDeletionService } from '../skills/deletionService';
import { runFileEmbeddingRecovery } from '../files/embeddingRecovery';
import { createFileProvisionRecovery } from '../files/operations';
import { cleanupMCPServerOAuth } from '~/mcp/oauth/cleanup';
import { createFavoriteRuntime } from '~/app/persistence';
import { createVectorFileDeleter } from '../files/rag';
import { FlowStateManager } from '~/flow/manager';
import { AccountFilesError } from './files';

/** Stored OAuth credentials are encrypted with a key read when the module loads. */
jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY = process.env.CREDS_KEY || 'a'.repeat(64);
  return jest.requireActual('@librechat/data-schemas');
});

const OWNER_BITS = 15;

let mongo: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  createModels(mongoose);
  await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
  /** The indexes that the methods used here wait for, built once and not in each first write. */
  await Promise.all(
    [
      'AgentEventSubscription',
      'IntegrationAccount',
      'Token',
      'AgentEventConnection',
      'AccessRole',
      'AclEntry',
      'AgentChannel',
      'ArtifactConsent',
      'ArtifactLink',
      'ArtifactReport',
      'MCPName',
      'Session',
      'Passkey',
      'ChatProject',
      'StoredResponse',
    ].map((name) => mongoose.models[name].createIndexes()),
  );
  methods = createMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

afterEach(async () => {
  /** Dropping the database would drop the indexes too. */
  await Promise.all(
    Object.values(mongoose.connection.collections).map((collection) => collection.deleteMany({})),
  );
});

const model = (name: string) => mongoose.models[name].collection;
const count = (name: string, filter: Record<string, unknown>) => model(name).countDocuments(filter);

async function seedUser(userId: mongoose.Types.ObjectId) {
  const user = userId.toString();
  await tenantStorage.run({ tenantId: 'tenant-1' }, () =>
    createSubscriptions(mongoose).create(user, {
      connection: 'conn_1',
      agentId: 'agent_1',
      events: ['github.check_suite.completed'],
      target: 'new',
      prompt: 'Look at the failing checks.',
      actors: 'write',
      bots: false,
      enabled: true,
    }),
  );
  await tenantStorage.run({ tenantId: 'tenant-1' }, () =>
    createIntegrationAccounts(mongoose).upsert({
      user,
      provider: 'github',
      account: { id: `gh-${user}`, login: `user-${user}` },
      client: 'oauth_app',
    }),
  );
  const skillId = new mongoose.Types.ObjectId();
  const mcpServerId = new mongoose.Types.ObjectId();
  const legacyServerId = new mongoose.Types.ObjectId();

  await model('Skill').insertOne({ _id: skillId, name: `skill-${user}`, author: userId });
  await model('SkillFile').insertOne({
    skillId,
    relativePath: 'notes.md',
    file_id: `skill-file-${user}`,
    filepath: `/uploads/${user}/notes.md`,
    source: 'local',
    author: userId,
  });
  await methods.grantPermission(
    PrincipalType.USER,
    userId,
    ResourceType.SKILL,
    skillId,
    OWNER_BITS,
    userId,
  );
  await model('MCPServer').insertMany([
    { _id: mcpServerId, serverName: `acl-${user}`, author: userId },
    { _id: legacyServerId, serverName: `legacy-${user}`, author: userId },
  ]);
  await methods.grantPermission(
    PrincipalType.USER,
    userId,
    ResourceType.MCPSERVER,
    mcpServerId,
    OWNER_BITS,
    userId,
  );
  await model('SharedLink').insertOne({ user, conversationId: `convo-${user}`, shareId: user });
  await model('File').insertMany([
    { user: userId, file_id: `file-a-${user}`, filepath: '/uploads/a', source: 'local' },
    { user: userId, file_id: `file-b-${user}`, filepath: '/uploads/b', source: 's3' },
  ]);
  await model('Conversation').insertOne({ user, conversationId: `convo-${user}` });
  await model('Transaction').insertOne({ user: userId, tokenType: 'prompt', rawAmount: -1 });
  await model('ToolFavorite').insertOne({ user: userId, itemType: 'tool', itemId: 'web' });
  await model('ChatProject').insertOne({ user, name: `project-${user}` });
  await model('AgentQueuedTurn').insertOne({ user: userId, conversationId: `convo-${user}` });
  await model('AgentQueuedTurnSequence').insertOne({
    user: userId,
    conversationId: `convo-${user}`,
  });
  await model('AgentKeyRun').insertOne({ user: userId, runId: `run-${user}` });
  await model('Config').insertOne({ principalType: PrincipalType.USER, principalId: user });
  await model('RefreshTokenBridge').insertOne({
    userId: user,
    tenantId: 'tenant-1',
    oldRefreshTokenHash: `hash-${user}`,
    encryptedNewRefreshToken: 'encrypted',
  });
  const created = await methods.createArtifact(
    {
      author: userId,
      title: 'Report',
      kind: 'html',
      files: [{ path: 'index.html', content: user }],
    },
    { fileSize: 1000, versionSize: 1000, files: 5, versions: 5, labelled: 5, uploads: 5 },
  );
  if (!created.ok) throw new Error(created.error.code);
  const { _id: artifactId, artifactId: artifact } = created.value.artifact;
  await methods.saveArtifactReport({
    user,
    number: 1,
    source: 'viewer',
    renderId: 'one',
    artifactId: artifact,
    expiresAt: new Date(Date.now() + 86_400_000),
    report: { status: 'ok', errors: [], violations: [], failedRequests: [] },
  });
  await methods.grantPermission(
    PrincipalType.USER,
    userId,
    ResourceType.ARTIFACT,
    artifactId,
    OWNER_BITS,
    userId,
  );
  return { skillId, mcpServerId, legacyServerId, artifact };
}

function createDeps() {
  const order: string[] = [];
  const checkpointDeletion: CheckpointDeletion = {
    conversationIds: () => [],
    remember: jest.fn(async () => {
      order.push('remember');
    }),
    cleanup: jest.fn(async () => {
      order.push('cleanup');
    }),
    acknowledge: jest.fn(async () => {
      order.push('acknowledge');
    }),
  };
  const deps = {
    ...methods,
    openCheckpointDeletion: jest.fn(async () => checkpointDeletion),
    deleteSharedLinks: deleteAllSharedLinksWithCleanup,
    deleteSubscriptions: createSubscriptions(mongoose).purge,
    withdrawTokenConnections: createConnections(mongoose).withdrawAdded,
    deleteStoredFiles: jest.fn(async (files: ErasureFile[]) => {
      order.push('deleteStoredFiles');
      return { deletedFileIds: files.map((file) => file.file_id), failedFileIds: [] };
    }),
    invalidateMCPServerTools: jest.fn(async () => undefined),
    disconnectMCPServer: jest.fn(async () => undefined),
  };
  const legacy: UserErasureDeps = deps;
  return { deps: legacy, plain: deps, checkpointDeletion, order };
}

async function finishSkillCleanup(skillId: mongoose.Types.ObjectId) {
  const deleteFile = jest.fn(async () => undefined);
  const worker = createSkillDeletionService({
    persistence: { ...methods, ...createSkillDeletionPersistenceAdapter(methods) },
    loadConfig: async () =>
      ({ skillDeletion: { finalizationEnabled: true } }) as unknown as AppConfig,
    getStrategyFunctions: () => ({ deleteFile }),
    runAsSystem: async (callback) => callback(),
    logger: { error: jest.fn(), warn: jest.fn() },
  });
  const sweep = worker.startSkillDeletionSweep({ sweepIntervalMs: 1_000 });
  try {
    for (let attempt = 0; attempt < 50; attempt++) {
      if ((await count('Skill', { _id: skillId })) === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(await count('Skill', { _id: skillId })).toBe(0);
    expect(await count('SkillFile', { skillId })).toBe(0);
    expect(deleteFile).toHaveBeenCalledTimes(1);
  } finally {
    sweep.stop();
  }
}

describe('eraseUserData', () => {
  const entries = ['plain', 'legacy'] as const;
  it.each(entries)('@scenario:erasure clears only the target via %s', async (entry) => {
    const userId = new mongoose.Types.ObjectId();
    const otherId = new mongoose.Types.ObjectId();
    const user = userId.toString();
    const { skillId, artifact } = await seedUser(userId);
    const other = await seedUser(otherId);
    const revision = (
      skill: mongoose.Types.ObjectId,
      toVersion: number,
      by: mongoose.Types.ObjectId,
    ) => ({
      skillId: skill,
      attemptId: randomUUID(),
      author: skill.equals(skillId) ? userId : otherId,
      userId: by,
      status: 'committed',
      fromVersion: toVersion - 1,
      toVersion,
    });
    await model('SkillRevision').insertMany([
      revision(skillId, 2, userId),
      revision(other.skillId, 2, userId),
      revision(other.skillId, 3, otherId),
    ]);
    for (const owner of [userId, otherId]) {
      await model('Balance').insertOne({ user: owner, tokenCredits: 1 });
      await model('AgentApiKey').insertOne({ userId: owner, keyHash: owner.toString() });
    }
    const legacy = mongoose.connection.db!.collection('assistants');
    const owned = await legacy.insertOne({ user: userId, tenantId: 'tenant-1' });
    const unrelated = await legacy.insertOne({ user: otherId, tenantId: 'tenant-1' });
    const handoffs = mongoose.connection.db!.collection('session_handoffs');
    await handoffs.insertMany([
      { userId: user, tenantId: 'tenant-1' },
      { userId: user, tenantId: null },
      { userId: otherId.toString(), tenantId: 'tenant-1' },
    ]);
    const { deps, plain, checkpointDeletion, order } = createDeps();

    const params = { userId: user, tenantId: 'tenant-1', checkpointer: { ttl: 60 } };
    if (entry === 'plain') await eraseAccountData(params, plain);
    else await eraseUserData(params, deps);

    expect(deps.openCheckpointDeletion).toHaveBeenCalledWith(user, 'tenant-1', undefined, {
      ttl: 60,
    });
    expect(checkpointDeletion.remember).toHaveBeenCalledWith([`convo-${user}`]);
    expect(order.slice(0, 4)).toEqual(['deleteStoredFiles', 'remember', 'cleanup', 'acknowledge']);
    expect(await count('Conversation', { user })).toBe(0);
    expect(await legacy.findOne({ _id: owned.insertedId })).toBeNull();
    expect(await legacy.findOne({ _id: unrelated.insertedId })).not.toBeNull();
    expect(await handoffs.countDocuments({ userId: user })).toBe(0);
    expect(await handoffs.countDocuments({ userId: otherId.toString() })).toBe(1);
    expect(await count('Balance', { user: userId })).toBe(0);
    expect(await count('Balance', { user: otherId })).toBe(1);
    expect(await count('AgentApiKey', { userId })).toBe(0);
    expect(await count('AgentApiKey', { userId: otherId })).toBe(1);
    expect(await count('AgentKeyRun', { user: userId })).toBe(0);
    expect(await count('AgentKeyRun', { user: otherId })).toBe(1);
    expect(await count('Config', { principalId: user })).toBe(0);
    expect(await count('Config', { principalId: otherId.toString() })).toBe(1);

    expect(deps.deleteStoredFiles).toHaveBeenCalledTimes(1);
    const storedFiles = (deps.deleteStoredFiles as jest.Mock).mock.calls[0][0];
    expect(storedFiles.map((file: { file_id: string }) => file.file_id).sort()).toEqual([
      `file-a-${user}`,
      `file-b-${user}`,
    ]);
    expect(await count('File', { user: userId })).toBe(0);

    expect(await methods.getSkillById(skillId)).toBeNull();
    expect(await count('Skill', { _id: skillId, deletionNeedsJournal: true })).toBe(1);
    expect(await count('SkillFile', { skillId })).toBe(1);
    expect(await methods.getArtifact(artifact)).toBeNull();
    expect(await count('ArtifactVersion', { artifactId: artifact })).toBe(0);
    expect(await count('ArtifactReport', { user: userId })).toBe(0);
    expect(await count('MCPServer', { author: userId })).toBe(0);
    expect(deps.invalidateMCPServerTools).toHaveBeenCalledWith(`acl-${user}`);
    expect(deps.invalidateMCPServerTools).toHaveBeenCalledWith(`legacy-${user}`);
    expect(deps.disconnectMCPServer).toHaveBeenCalledWith(`acl-${user}`);
    expect(deps.disconnectMCPServer).toHaveBeenCalledWith(`legacy-${user}`);
    expect(await count('SharedLink', { user })).toBe(0);
    expect(await count('AclEntry', { principalId: userId })).toBe(0);
    await finishSkillCleanup(skillId);
    expect(await count('SkillRevision', { skillId })).toBe(0);
    expect(await count('SkillRevision', { skillId: other.skillId, userId })).toBe(0);
    expect(await count('SkillRevision', { skillId: other.skillId })).toBe(2);
    expect(await count('SkillRevision', { userId: otherId })).toBe(1);
    expect(await count('Transaction', { user: userId })).toBe(0);
    expect(await count('ToolFavorite', { user: userId })).toBe(0);
    expect(await count('ChatProject', { user })).toBe(0);
    expect(await count('AgentQueuedTurn', { user: userId })).toBe(0);
    expect(await count('AgentQueuedTurnSequence', { user: userId })).toBe(0);
    expect(await count('RefreshTokenBridge', { userId: user })).toBe(0);
    expect(await count('AgentEventSubscription', { user: userId })).toBe(0);
    expect(await count('IntegrationAccount', { user })).toBe(0);

    expect(await count('Skill', { _id: other.skillId })).toBe(1);
    expect(await methods.getArtifactSnapshot(other.artifact)).not.toBeNull();
    expect(await count('ArtifactReport', { user: otherId })).toBe(1);
    expect(await count('MCPServer', { author: otherId })).toBe(2);
    expect(await count('SharedLink', { user: otherId.toString() })).toBe(1);
    expect(await count('File', { user: otherId })).toBe(2);
    expect(await count('Conversation', { user: otherId.toString() })).toBe(1);
    expect(await count('ToolFavorite', { user: otherId })).toBe(1);
    expect(await count('ChatProject', { user: otherId.toString() })).toBe(1);
    expect(await count('AgentQueuedTurn', { user: otherId })).toBe(1);
    expect(await count('AgentQueuedTurnSequence', { user: otherId })).toBe(1);
    expect(await count('RefreshTokenBridge', { userId: otherId.toString() })).toBe(1);
    expect(await count('AgentEventSubscription', { user: otherId })).toBe(1);
    expect(await count('IntegrationAccount', { user: otherId.toString() })).toBe(1);
  });

  it('removes files that uploads already running add while the account is erased', async () => {
    const userId = new mongoose.Types.ObjectId();
    const user = userId.toString();
    await seedUser(userId);
    const { deps } = createDeps();
    const add = (file_id: string) =>
      model('File').insertOne({ user: userId, file_id, filepath: '/uploads/c', source: 'local' });
    const deleteMessages = deps.deleteMessages;
    const deleteSchedules = deps.deleteSchedulesByUser;
    const removed: string[][] = [];
    const keysAt: number[] = [];
    const deleteKeys = jest.spyOn(deps, 'deleteUserKey');
    await eraseUserData(
      { userId: user },
      {
        ...deps,
        deleteStoredFiles: async (files) => {
          removed.push(files.map((file) => file.file_id));
          keysAt.push(deleteKeys.mock.calls.length);
          return { deletedFileIds: files.map((file) => file.file_id), failedFileIds: [] };
        },
        deleteMessages: async (filter) => {
          await add('during-chats');
          return deleteMessages(filter);
        },
        deleteSchedulesByUser: async (id) => {
          await add('at-the-end');
          return deleteSchedules(id);
        },
      },
    );
    expect(removed).toEqual([
      [`file-a-${user}`, `file-b-${user}`],
      ['during-chats'],
      ['at-the-end'],
    ]);
    expect(keysAt).toEqual([0, 0, 1]);
    expect(await count('File', { user: userId })).toBe(0);
  });

  describe('files that cannot be removed', () => {
    const startedAt = new Date();
    const uploads = {
      unanswered: {
        provisioning: ['a'],
        searchUploads: [{ token: 'a', namespace: 'agent', startedAt }],
      },
      legacy: { provisioning: ['old'] },
    };

    it.each(['unanswered', 'legacy'] as const)(
      'keeps the whole account when an %s upload locks a file',
      async (kind) => {
        const userId = new mongoose.Types.ObjectId();
        const user = userId.toString();
        await seedUser(userId);
        await model('File').updateOne(
          { user: userId, file_id: `file-a-${user}` },
          { $set: { filename: 'private-name.csv', storageOperations: uploads[kind] } },
        );
        const { deps } = createDeps();
        const params = { userId: user, fileConfig: { vectorUploadSettleHours: 2 } };

        const error = await eraseUserData(params, deps).catch((thrown: unknown) => thrown);

        if (!(error instanceof AccountFilesError)) throw error;
        expect(error.toOwnerFailure()).toEqual({
          code: 'ACCOUNT_FILES_LOCKED',
          count: 1,
          filenames: ['private-name.csv'],
          ...(kind === 'unanswered' && {
            until: new Date(startedAt.getTime() + 2 * 3_600_000).toISOString(),
          }),
        });
        expect(deps.deleteStoredFiles).not.toHaveBeenCalled();
        expect(deps.openCheckpointDeletion).not.toHaveBeenCalled();
        expect(await count('File', { user: userId })).toBe(2);
        expect(await count('Conversation', { user })).toBe(1);

        await model('File').updateMany({ user: userId }, { $unset: { storageOperations: '' } });
        await eraseUserData(params, deps);
        expect(await count('File', { user: userId })).toBe(0);
        expect(await count('Conversation', { user })).toBe(0);
      },
    );

    it('keeps the chats when an upload locks a file after the first look', async () => {
      const userId = new mongoose.Types.ObjectId();
      const user = userId.toString();
      await seedUser(userId);
      const { deps } = createDeps();
      const until = '2026-12-28T10:00:00.000Z';
      (deps.deleteStoredFiles as jest.Mock).mockResolvedValueOnce({
        deletedFileIds: [`file-b-${user}`],
        failedFileIds: [`file-a-${user}`],
        lockedFiles: [{ file_id: `file-a-${user}`, until }],
      });
      await expect(eraseUserData({ userId: user }, deps)).rejects.toMatchObject({
        code: 'ACCOUNT_FILES_LOCKED',
        fileIds: [`file-a-${user}`],
        until,
      });
      expect(await count('Conversation', { user })).toBe(1);
    });
  });

  it('finishes on a second attempt after stopping behind any single step', async () => {
    const collections = ['File', 'Conversation', 'Transaction', 'ChatProject', 'MCPServer'];
    const left = async (userId: mongoose.Types.ObjectId) => {
      const user = userId.toString();
      const owner = { $or: [{ user }, { user: userId }, { author: userId }] };
      return Promise.all(collections.map((name) => count(name, owner)));
    };
    /** Every step that ran, stopping right after step number `stopAfter` took effect. */
    const run = async (userId: mongoose.Types.ObjectId, stopAfter = Infinity) => {
      const steps: string[] = [];
      const { deps } = createDeps();
      const counted = new Proxy(deps, {
        get: (target, key) => {
          const step: unknown = Reflect.get(target, key);
          if (typeof step !== 'function') return step;
          return async (...args: unknown[]) => {
            steps.push(String(key));
            const position = steps.length;
            const result: unknown = await step(...args);
            if (position === stopAfter) throw new Error('stopped');
            return result;
          };
        },
      });
      const error = await eraseUserData({ userId: userId.toString() }, counted).then(
        () => null,
        (thrown: unknown) => thrown,
      );
      return { steps, error };
    };

    const first = new mongoose.Types.ObjectId();
    await seedUser(first);
    const { steps, error } = await run(first);
    expect(error).toBeNull();
    expect(steps.indexOf('deleteStoredFiles')).toBeLessThan(steps.indexOf('deleteConvos'));
    expect(steps.length).toBeGreaterThan(30);

    for (let stop = 1; stop <= steps.length; stop++) {
      const userId = new mongoose.Types.ObjectId();
      await seedUser(userId);
      const stopped = await run(userId, stop);
      const context = `${stop}: ${steps[stop - 1]}`;
      if (stopped.error == null) {
        /** The cascade treats a few steps as best effort and carries on without them. */
        expect([context, steps[stop - 1]]).toEqual([
          context,
          expect.stringMatching(/^(invalidateMCPServerTools|disconnectMCPServer)$/),
        ]);
      }
      if (stop < steps.indexOf('deleteConvos')) {
        expect([context, await count('Conversation', { user: userId.toString() })]).toEqual([
          context,
          1,
        ]);
      }
      expect([context, (await run(userId)).error]).toEqual([context, null]);
      expect([context, await left(userId)]).toEqual([context, collections.map(() => 0)]);
    }
  }, 120_000);

  it('withdraws event connections made with the account token, and no others', async () => {
    const userId = new mongoose.Types.ObjectId();
    const otherId = new mongoose.Types.ObjectId();
    const connections = createConnections(mongoose);
    const add = (createdBy: string) =>
      connections.token({
        account: { id: '42', name: 'octocat' },
        token: 'github_pat_example_token',
        secret: 'a-webhook-secret-of-some-length',
        createdBy,
      });
    const { own, others } = await tenantStorage.run({ tenantId: 'tenant-1' }, async () => {
      await connections.bind({
        provider: 'github',
        installation: '7',
        account: { id: '1', name: 'acme' },
        createdBy: userId.toString(),
      });
      return { own: await add(userId.toString()), others: await add(otherId.toString()) };
    });
    if (!own.resourceId) throw new Error('The connection has no access entries to share');
    await methods.grantPermission(
      PrincipalType.USER,
      otherId,
      ResourceType.EVENT_CONNECTION,
      own.resourceId,
      1,
      userId,
    );
    const { plain } = createDeps();
    const erase = () => eraseAccountData({ userId: userId.toString() }, plain);

    /** A later step fails: the connection stays withdrawn and the retry leaves it as it is. */
    jest.spyOn(plain, 'deleteSchedulesByUser').mockRejectedValueOnce(new Error('unavailable'));
    await expect(erase()).rejects.toThrow('unavailable');
    expect(await count('AgentEventConnection', { id: own.id, status: 'suspended' })).toBe(1);
    await erase();

    await expect(connections.held(own.id)).resolves.toMatchObject({
      connection: { removing: true, status: 'suspended' },
      revision: 1,
    });
    await expect(connections.pending(10)).resolves.toEqual([own.id]);
    expect(await count('AgentEventConnection', { id: others.id, status: 'active' })).toBe(1);
    expect(await count('AgentEventConnection', { installation: '7', status: 'active' })).toBe(1);
  });

  it('keeps the transaction ledger when the operator retains it', async () => {
    const userId = new mongoose.Types.ObjectId();
    await seedUser(userId);
    const { deps } = createDeps();

    await eraseUserData({ userId: userId.toString(), keepTransactions: true }, deps);

    expect(await count('Transaction', { user: userId })).toBe(1);
    expect(await count('Conversation', { user: userId.toString() })).toBe(0);
  });

  it('deletes pre-tenancy refresh bridges while running in the active tenant context', async () => {
    const userId = new mongoose.Types.ObjectId();
    await seedUser(userId);
    await model('RefreshTokenBridge').insertOne({
      userId: userId.toString(),
      oldRefreshTokenHash: 'legacy-hash',
      encryptedNewRefreshToken: 'encrypted',
    });
    const { deps } = createDeps();

    await tenantStorage.run({ tenantId: 'tenant-1' }, async () =>
      eraseUserData({ userId: userId.toString(), tenantId: 'tenant-1' }, deps),
    );

    expect(await count('RefreshTokenBridge', { userId: userId.toString() })).toBe(0);
  });

  it('removes refresh bridges written before tenancy for a tenant user', async () => {
    const userId = new mongoose.Types.ObjectId();
    await seedUser(userId);
    const { deps } = createDeps();
    const calls: unknown[] = [];
    (deps as { deleteRefreshTokenBridges: unknown }).deleteRefreshTokenBridges = jest.fn(
      async (data: unknown) => {
        calls.push(data);
        return { acknowledged: true, deletedCount: 0 };
      },
    );

    await eraseUserData({ userId: userId.toString(), tenantId: 'tenant-1' }, deps);

    expect(calls).toEqual([
      { userId: userId.toString(), tenantId: 'tenant-1' },
      { userId: userId.toString() },
    ]);
  });

  it('cleans OAuth state of users a removed MCP server was shared with', async () => {
    const userId = new mongoose.Types.ObjectId();
    const viewerId = new mongoose.Types.ObjectId();
    const strangerId = new mongoose.Types.ObjectId();
    const { mcpServerId } = await seedUser(userId);
    await methods.grantPermission(
      PrincipalType.USER,
      viewerId,
      ResourceType.MCPSERVER,
      mcpServerId,
      1,
      userId,
    );
    const serverName = `acl-${userId}`;
    await model('Token').insertMany(
      [viewerId, strangerId].map((tokenUser) => ({
        userId: tokenUser,
        type: 'mcp_oauth',
        identifier: `mcp:${serverName}`,
        token: 'encrypted',
        expiresAt: new Date(Date.now() + 60_000),
      })),
    );
    const { deps } = createDeps();
    const fenced: string[] = [];
    const uninstalled: Array<[string, string]> = [];
    deps.mcpOAuth = {
      getServerConfig: jest.fn(async () => undefined),
      getUserPrincipals: jest.fn(async (candidate: string) =>
        candidate === viewerId.toString()
          ? [{ principalType: PrincipalType.USER, principalId: candidate }]
          : [],
      ),
      resolveAllowlists: jest.fn(async () => ({})),
      invalidateUserTools: jest.fn(async (candidate: string, fencedServer: string) => {
        if (fencedServer === serverName) {
          fenced.push(candidate);
        }
      }),
      uninstallOAuthMCP: jest.fn(async (candidate: string, pluginKey: string) => {
        if (pluginKey === `mcp_${serverName}`) {
          uninstalled.push([candidate, pluginKey]);
        }
      }),
    };

    await eraseUserData({ userId: userId.toString() }, deps);

    const expected = [userId.toString(), viewerId.toString()].sort();
    expect([...fenced].sort()).toEqual(expected);
    expect(uninstalled.map(([candidate]) => candidate).sort()).toEqual(expected);
    expect(uninstalled.every(([, key]) => key === `mcp_${serverName}`)).toBe(true);
    expect(await count('MCPServer', { author: userId })).toBe(0);
  });

  it('never treats token holders of a same-named server in another tenant as shared users', async () => {
    const userId = new mongoose.Types.ObjectId();
    const foreignId = new mongoose.Types.ObjectId();
    await seedUser(userId);
    const serverName = `acl-${userId}`;
    await model('Token').insertOne({
      userId: foreignId,
      tenantId: 'tenant-2',
      type: 'mcp_oauth',
      identifier: `mcp:${serverName}`,
      token: 'encrypted',
      expiresAt: new Date(Date.now() + 60_000),
    });
    const { deps } = createDeps();
    const touched: string[] = [];
    deps.mcpOAuth = {
      getUserPrincipals: jest.fn(async (candidate: string) => {
        touched.push(candidate);
        return [];
      }),
      resolveAllowlists: jest.fn(async () => ({})),
      uninstallOAuthMCP: jest.fn(async () => undefined),
    };

    await eraseUserData({ userId: userId.toString() }, deps);

    expect(touched).not.toContain(foreignId.toString());
    expect(await count('Token', { userId: foreignId })).toBe(1);
  });

  it('keeps the server and its ACLs when shared-user OAuth cleanup fails, so a retry finishes it', async () => {
    const userId = new mongoose.Types.ObjectId();
    const viewerId = new mongoose.Types.ObjectId();
    const { mcpServerId } = await seedUser(userId);
    await methods.grantPermission(
      PrincipalType.USER,
      viewerId,
      ResourceType.MCPSERVER,
      mcpServerId,
      1,
      userId,
    );
    const serverName = `acl-${userId}`;
    await model('Token').insertOne({
      userId: viewerId,
      type: 'mcp_oauth',
      identifier: `mcp:${serverName}`,
      token: 'encrypted',
      expiresAt: new Date(Date.now() + 60_000),
    });
    const { deps } = createDeps();
    const uninstalled: string[] = [];
    let outage = true;
    deps.mcpOAuth = {
      getUserPrincipals: jest.fn(async (candidate: string) =>
        candidate === viewerId.toString()
          ? [{ principalType: PrincipalType.USER, principalId: candidate }]
          : [],
      ),
      resolveAllowlists: jest.fn(async () => ({})),
      uninstallOAuthMCP: jest.fn(async (candidate: string, pluginKey: string) => {
        if (outage) {
          throw new Error('redis down');
        }
        if (pluginKey === `mcp_${serverName}`) {
          uninstalled.push(candidate);
        }
      }),
    };

    await expect(eraseUserData({ userId: userId.toString() }, deps)).rejects.toThrow(
      'MCP OAuth cleanup failed',
    );
    expect(await count('MCPServer', { _id: mcpServerId })).toBe(1);
    expect(await count('AclEntry', { resourceId: mcpServerId })).toBe(2);

    outage = false;
    await eraseUserData({ userId: userId.toString() }, deps);

    expect(uninstalled).toContain(viewerId.toString());
    expect(await count('MCPServer', { _id: mcpServerId })).toBe(0);
  });

  it('signals session revocation even when a later step fails', async () => {
    const userId = new mongoose.Types.ObjectId();
    await seedUser(userId);
    const { deps } = createDeps();
    const onSessionsDeleted = jest.fn();
    (deps.deletePresets as jest.Mock) = jest.fn().mockRejectedValue(new Error('presets down'));

    await expect(
      eraseUserData({ userId: userId.toString() }, { ...deps, onSessionsDeleted }),
    ).rejects.toThrow('presets down');

    expect(onSessionsDeleted).toHaveBeenCalledTimes(1);
  });

  it('erases nothing past conversations when checkpoint capture fails', async () => {
    const userId = new mongoose.Types.ObjectId();
    await seedUser(userId);
    const { deps, checkpointDeletion } = createDeps();
    (checkpointDeletion.cleanup as jest.Mock).mockRejectedValueOnce(new Error('store down'));

    await expect(eraseUserData({ userId: userId.toString() }, deps)).rejects.toThrow('store down');

    expect(checkpointDeletion.acknowledge).not.toHaveBeenCalled();
    expect(await count('File', { user: userId })).toBe(0);
    expect(await count('Skill', { author: userId })).toBe(1);
  });

  it('stops before group and ACL cleanup when the MCP server lookup fails', async () => {
    const userId = new mongoose.Types.ObjectId();
    await seedUser(userId);
    const { deps } = createDeps();
    const failingDeps: UserErasureDeps = {
      ...deps,
      findUserErasableMCPServers: jest.fn().mockRejectedValue(new Error('mongo down')),
    };

    await expect(eraseUserData({ userId: userId.toString() }, failingDeps)).rejects.toThrow(
      'mongo down',
    );

    expect(await count('MCPServer', { author: userId })).toBe(2);
    expect(await count('AclEntry', { principalId: userId })).toBeGreaterThan(0);
  });

  it('surfaces a failed leaf delete and stops before the steps after it', async () => {
    const userId = new mongoose.Types.ObjectId();
    await seedUser(userId);
    const { deps } = createDeps();
    const presetsError = new Error('presets down');
    const failingDeps: UserErasureDeps = {
      ...deps,
      deletePresets: jest.fn().mockRejectedValue(presetsError),
      deleteAllUserMemories: jest.fn().mockRejectedValue(new Error('memories down')),
      deleteSharedLinks: jest.fn(async () => undefined),
    };
    const deleteToolCalls = jest.spyOn(failingDeps, 'deleteToolCalls');

    await expect(eraseUserData({ userId: userId.toString() }, failingDeps)).rejects.toBe(
      presetsError,
    );

    expect(deleteToolCalls).toHaveBeenCalledTimes(1);
    expect(failingDeps.deleteSharedLinks).not.toHaveBeenCalled();
    expect(await count('MCPServer', { author: userId })).toBe(2);
  });

  it.each(['readers', 'owners', 'cutoff', 'rag', 'settled'])(
    'preflights %s before deleting chats',
    async (blocker) => {
      const owner = new mongoose.Types.ObjectId();
      const userId = owner.toString();
      await seedUser(owner);
      await model('Message').insertOne({
        user: userId,
        messageId: 'message',
        conversationId: `convo-${userId}`,
      });
      await model('File').updateOne(
        { user: owner },
        {
          $set: {
            embedded: blocker !== 'settled',
            ...(blocker === 'settled' && {
              storageOperations: {
                provisioning: ['a'],
                searchUploads: [{ token: 'a', namespace: 'agent', startedAt: new Date(0) }],
              },
            }),
            trashedAt: new Date(),
            ...(blocker !== 'owners' && {
              embeddingOwnersComplete: true,
              embeddingOwnersTrackedAt: new Date(),
            }),
          },
        },
      );
      const { deps } = createDeps();
      await expect(
        eraseUserData(
          {
            userId,
            ragEnabled: blocker !== 'rag' && blocker !== 'settled',
            fileConfig: {
              retainedFileCleanup: blocker !== 'readers',
              vectorOwnershipTrackingStart:
                blocker === 'cutoff' ? undefined : '2020-01-01T00:00:00Z',
            },
          },
          deps,
        ),
      ).rejects.toMatchObject({ code: 'ACCOUNT_FILES_BLOCKED', count: 1 });
      expect(deps.openCheckpointDeletion).not.toHaveBeenCalled();
      expect(deps.deleteStoredFiles).not.toHaveBeenCalled();
      expect(await count('Conversation', { user: userId })).toBe(1);
      expect(await count('Message', { user: userId })).toBe(1);
      expect(await count('File', { user: owner })).toBe(2);
    },
  );

  it('finishes erasure after offline legacy recovery without backdating ownership', async () => {
    const owner = new mongoose.Types.ObjectId();
    const userId = owner.toString();
    await seedUser(owner);
    const { insertedId } = await model('File').insertOne({
      user: owner,
      file_id: 'legacy',
      source: 'local',
      embedded: true,
      metadata: { embeddedEntities: ['known-agent'] },
    });
    const { deps } = createDeps();
    const params = { userId };
    await expect(eraseUserData(params, deps)).rejects.toMatchObject({
      code: 'ACCOUNT_FILES_BLOCKED',
      fileIds: ['legacy'],
    });
    const recovery = {
      connect: jest.fn(),
      disconnect: jest.fn(),
      reconcile: methods.reconcileOfflineFileEmbeddings,
      write: jest.fn(),
      writeError: jest.fn(),
    };
    const args = [String(insertedId), userId, '--no-tenant', '--confirm-offline-vectors-absent'];
    expect(await runFileEmbeddingRecovery(args.slice(0, -1), recovery)).toBe(2);
    expect(recovery.connect).not.toHaveBeenCalled();
    expect(
      await runFileEmbeddingRecovery(
        [args[0], String(new mongoose.Types.ObjectId()), ...args.slice(2)],
        recovery,
      ),
    ).toBe(1);
    expect(
      await runFileEmbeddingRecovery([args[0], userId, 'wrong-tenant', args[3]], recovery),
    ).toBe(1);
    await model('File').updateOne(
      { _id: insertedId },
      { $set: { 'storageOperations.provisioning': ['active'] } },
    );
    expect(await runFileEmbeddingRecovery(args, recovery)).toBe(1);
    await model('File').updateOne({ _id: insertedId }, { $unset: { storageOperations: '' } });
    expect(await count('File', { _id: insertedId, embedded: true })).toBe(1);
    expect(await runFileEmbeddingRecovery(args, recovery)).toBe(0);
    expect(await runFileEmbeddingRecovery(args, recovery)).toBe(0);
    expect(
      await count('File', {
        _id: insertedId,
        embedded: false,
        embeddingOwnersComplete: { $exists: false },
        'metadata.embeddedEntities': { $exists: false },
        'metadata.searchDestination': true,
      }),
    ).toBe(1);
    await eraseUserData(params, deps);
    expect(await count('File', { user: owner })).toBe(0);
    expect(await count('Conversation', { user: userId })).toBe(0);
  });

  it('resumes account erasure after a tracked File Search namespace temporarily fails', async () => {
    const owner = new mongoose.Types.ObjectId();
    const userId = owner.toString();
    await seedUser(owner);
    const fileId = `file-a-${userId}`;
    await model('File').updateOne(
      { user: owner, file_id: fileId },
      {
        $set: {
          embedded: true,
          embeddingOwnersComplete: true,
          embeddingOwnersTrackedAt: new Date(),
          metadata: { embeddedEntities: ['agent'] },
        },
      },
    );
    const fileConfig = {
      retainedFileCleanup: true,
      vectorOwnershipTrackingStart: '2020-01-01T00:00:00Z',
    };
    const baseUrl = 'http://rag.test';
    const env = jest.replaceProperty(process, 'env', { ...process.env, RAG_API_URL: undefined });
    const namespaces = new Set(['agent', 'default']);
    let outage = true;
    const httpClient = {
      delete: jest
        .fn()
        .mockImplementation(async (_url: string, req: { params?: { entity_id?: string } }) => {
          const namespace = req.params?.entity_id ?? 'default';
          if (namespace === 'agent' && outage) throw new Error('RAG unavailable');
          if (!namespaces.delete(namespace)) {
            throw Object.assign(new Error('Already absent'), { response: { status: 404 } });
          }
        }),
      get: jest.fn().mockResolvedValue({ data: [] }),
    };
    const deleteVectors = createVectorFileDeleter({
      baseUrl,
      httpClient,
      generateToken: () => 'token',
      ownershipTrackingStart: fileConfig.vectorOwnershipTrackingStart,
    });
    const primary = jest.fn(async () => undefined);
    const deleteStorage = createDeleteFileWithSecondaryStorage<
      { user: { id: string }; config: { fileConfig: typeof fileConfig } },
      Parameters<UserErasureDeps['deleteStoredFiles']>[0][number],
      never
    >({
      source: 'local',
      deleteFile: primary,
      getDeleteFile: () => (req, file) => deleteVectors({ user: req.user }, file),
      fileStorage: { ...methods, recovery: createFileProvisionRecovery() },
      clearFileEmbeddings: methods.clearFileEmbeddings,
      isFileStorageClean: methods.isFileStorageClean,
      logger,
    });
    const { deps } = createDeps();
    deps.deleteStoredFiles = async (files) => {
      for (const file of files) {
        if (file.file_id === fileId)
          await deleteStorage({ user: { id: userId }, config: { fileConfig } }, file);
      }
      return { deletedFileIds: files.map((file) => file.file_id), failedFileIds: [] };
    };
    try {
      await expect(eraseUserData({ userId, fileConfig, ragEnabled: true }, deps)).rejects.toThrow(
        'Vector deletion was not confirmed',
      );
      expect(primary).not.toHaveBeenCalled();
      expect(namespaces).toEqual(new Set(['agent']));
      expect(await count('File', { user: owner, file_id: fileId, embedded: true })).toBe(1);
      outage = false;
      await eraseUserData({ userId, fileConfig, ragEnabled: true }, deps);
      expect(httpClient.get).toHaveBeenCalledTimes(1);
      expect(primary).toHaveBeenCalledTimes(1);
      expect(namespaces.size).toBe(0);
      expect(await count('File', { user: owner })).toBe(0);
    } finally {
      env.restore();
    }
  });

  it('removes stored files while the user keys their provider clients need still exist', async () => {
    const userId = new mongoose.Types.ObjectId();
    await seedUser(userId);
    const { deps, order } = createDeps();
    const deleteUserKey = deps.deleteUserKey;
    const orderedDeps: UserErasureDeps = {
      ...deps,
      deleteUserKey: jest.fn(async (params) => {
        order.push('deleteUserKey');
        return deleteUserKey(params);
      }),
    };

    await eraseUserData({ userId: userId.toString() }, orderedDeps);

    expect(order.indexOf('deleteStoredFiles')).toBeLessThan(order.indexOf('deleteUserKey'));
  });

  it.each(['reported', 'thrown', 'unreported'])('keeps anchors on %s failure', async (failure) => {
    const userId = new mongoose.Types.ObjectId();
    await seedUser(userId);
    const { deps } = createDeps();
    const removeKeys = jest.spyOn(deps, 'deleteUserKey');
    if (failure === 'thrown') {
      (deps.deleteStoredFiles as jest.Mock).mockRejectedValueOnce(new Error('provider down'));
    } else {
      (deps.deleteStoredFiles as jest.Mock).mockResolvedValueOnce({
        deletedFileIds: [],
        failedFileIds: failure === 'reported' ? [`file-a-${userId}`] : [],
      });
    }

    await expect(eraseUserData({ userId: userId.toString() }, deps)).rejects.toThrow();
    expect(await count('File', { user: userId })).toBe(2);
    expect(await count('Conversation', { user: userId.toString() })).toBe(1);
    expect(removeKeys).not.toHaveBeenCalled();
    expect(await count('MCPServer', { author: userId })).toBe(2);

    await eraseUserData({ userId: userId.toString() }, deps);
    expect(await count('File', { user: userId })).toBe(0);
  });

  it('calls deleteUserPrompts with the user id during erasure', async () => {
    const userId = new mongoose.Types.ObjectId();
    await seedUser(userId);
    const { deps } = createDeps();
    const deleteUserPrompts = jest.fn(async () => undefined);

    await eraseUserData({ userId: userId.toString() }, { ...deps, deleteUserPrompts });

    expect(deleteUserPrompts).toHaveBeenCalledWith(userId.toString());
  });

  it('names the member tenant when removing the user from groups, for cache eviction', async () => {
    const userId = new mongoose.Types.ObjectId();
    await seedUser(userId);
    const groupId = new mongoose.Types.ObjectId();
    await model('Group').insertOne({
      _id: groupId,
      name: 'Team',
      source: 'local',
      tenantId: 'tenant-1',
      memberIds: [userId.toString()],
    });
    const { deps } = createDeps();
    const removeUserFromAllGroups = jest.fn(deps.removeUserFromAllGroups);

    await eraseUserData(
      { userId: userId.toString(), tenantId: 'tenant-1' },
      { ...deps, removeUserFromAllGroups },
    );

    expect(removeUserFromAllGroups).toHaveBeenCalledWith(userId.toString(), 'tenant-1');
    expect(await count('Group', { _id: groupId, memberIds: userId.toString() })).toBe(0);
  });

  for (const modelName of ['Agent', 'PromptGroup']) {
    it(`keeps the account erasable when the ${modelName} lookup fails`, async () => {
      const userId = new mongoose.Types.ObjectId();
      await seedUser(userId);
      const { deps } = createDeps();
      const find = jest.spyOn(mongoose.models[modelName], 'find').mockImplementationOnce(() => {
        throw new Error(`${modelName} store down`);
      });

      try {
        await expect(eraseUserData({ userId: userId.toString() }, deps)).rejects.toThrow(
          `${modelName} store down`,
        );
      } finally {
        find.mockRestore();
      }

      expect(await count('MCPServer', { author: userId })).toBe(2);
    });
  }

  it('leaves no grant on a legacy shared link first viewed while the account is erased', async () => {
    const userId = new mongoose.Types.ObjectId();
    const user = userId.toString();
    await seedUser(userId);
    await methods.seedDefaultRoles();
    const link = {
      _id: new mongoose.Types.ObjectId(),
      user,
      conversationId: `legacy-${user}`,
      shareId: `legacy-${user}`,
      isPublic: true,
    };
    await model('SharedLink').insertOne(link);
    const { deps } = createDeps();
    deps.deleteSharedLinks = (id) => deleteAllSharedLinksWithCleanup(id, { awaitCleanup: true });
    /** The view read the link before the erasure reached it, and grants after its ACL cleanup. */
    const deleteLinks = model('SharedLink').deleteMany.bind(model('SharedLink'));
    jest.spyOn(model('SharedLink'), 'deleteMany').mockImplementationOnce(async (...args) => {
      await autoMigrateLegacyLink(link);
      return deleteLinks(...args);
    });

    await eraseUserData({ userId: user }, deps);

    expect(await count('SharedLink', { user })).toBe(0);
    expect(await count('AclEntry', { resourceId: link._id })).toBe(0);
  });
});

describe('removing a shared MCP server with its owner', () => {
  const SERVER_URL = 'https://mcp.example.com/mcp';
  const serverConfig = { type: 'streamable-http' as const, url: SERVER_URL, oauth: {} };

  /** The host teardown the CLI wires, with only the provider's revocation endpoint replaced. */
  function createOAuthHost(
    revokeOAuthToken: jest.Mock,
    deleteTokens: typeof methods.deleteTokens = methods.deleteTokens,
  ) {
    const flowManager = new FlowStateManager<MCPOAuthTokens | null>(new Keyv(), { ttl: 60_000 });
    const uninstallOAuthMCP: MCPOAuthErasureHooks['uninstallOAuthMCP'] = (
      userId,
      pluginKey,
      appConfig,
      config,
      teardown,
    ) =>
      cleanupMCPServerOAuth({
        userId,
        pluginKey,
        appConfig,
        serverConfigOverride: config,
        teardown,
        dependencies: {
          flowManager,
          oauthHandler: {
            generateFlowId: MCPOAuthHandler.generateFlowId.bind(MCPOAuthHandler),
            generateTokenFlowId: MCPOAuthHandler.generateTokenFlowId.bind(MCPOAuthHandler),
            deleteFlowAndStateMapping:
              MCPOAuthHandler.deleteFlowAndStateMapping.bind(MCPOAuthHandler),
            revokeOAuthToken,
          },
          tokenStorage: MCPTokenStorage,
          findToken: methods.findToken,
          deleteTokens,
          getServerConfig: async () => undefined,
          ensureConfigServers: async () => ({}),
          isRegisteredOAuthServer: async () => false,
        },
      });
    return { flowManager, uninstallOAuthMCP };
  }

  async function authorize(userId: mongoose.Types.ObjectId, serverName: string) {
    await MCPTokenStorage.storeTokens({
      userId: userId.toString(),
      serverName,
      tokens: {
        access_token: `access-${userId}`,
        refresh_token: `refresh-${userId}`,
        token_type: 'Bearer',
        expires_in: 3600,
      },
      createToken: methods.createToken,
      updateToken: methods.updateToken,
      findToken: methods.findToken,
      deleteTokens: methods.deleteTokens,
      clientInfo: { client_id: 'shared-client', client_secret: 'shared-secret' },
      metadata: {
        issuer: 'https://auth.example.com',
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
        revocation_endpoint: 'https://auth.example.com/revoke',
        response_types_supported: ['code'],
        server_url: SERVER_URL,
        client_source: 'dynamic',
      },
    });
  }

  async function share(
    serverId: mongoose.Types.ObjectId,
    ownerId: mongoose.Types.ObjectId,
    principalType: PrincipalType,
    principalId: mongoose.Types.ObjectId,
  ) {
    await methods.grantPermission(
      principalType,
      principalId,
      ResourceType.MCPSERVER,
      serverId,
      1,
      ownerId,
    );
  }

  function createServerDeps(oauth: MCPOAuthErasureHooks) {
    const { deps } = createDeps();
    return { ...deps, mcpOAuth: oauth };
  }

  it('fences viewers who reach the server through its ACL without an OAuth token', async () => {
    const ownerId = new mongoose.Types.ObjectId();
    const directViewerId = new mongoose.Types.ObjectId();
    const groupViewerId = new mongoose.Types.ObjectId();
    const externalViewerId = new mongoose.Types.ObjectId();
    const outsiderId = new mongoose.Types.ObjectId();
    const { mcpServerId } = await seedUser(ownerId);
    const serverName = `acl-${ownerId}`;
    await model('User').insertMany([
      { _id: groupViewerId, email: `group-${groupViewerId}@example.com` },
      {
        _id: externalViewerId,
        email: `ext-${externalViewerId}@example.com`,
        idOnTheSource: 'entra-1',
      },
      { _id: outsiderId, email: `out-${outsiderId}@example.com` },
    ]);
    const groupId = new mongoose.Types.ObjectId();
    await model('Group').insertOne({
      _id: groupId,
      name: 'Viewers',
      source: 'local',
      memberIds: [groupViewerId.toString(), 'entra-1'],
    });
    await share(mcpServerId, ownerId, PrincipalType.USER, directViewerId);
    await share(mcpServerId, ownerId, PrincipalType.GROUP, groupId);
    const fenced: string[] = [];
    const disconnected: string[] = [];
    const uninstalled: string[] = [];
    const deps = createServerDeps({
      getServerConfig: async () => ({ type: 'streamable-http', url: SERVER_URL }),
      getUserPrincipals: (candidate) => methods.getUserPrincipals({ userId: candidate }),
      resolveAllowlists: async () => ({}),
      invalidateUserTools: async (candidate, fencedServer) => {
        if (fencedServer === serverName) fenced.push(candidate);
      },
      disconnectUser: async (candidate, fencedServer) => {
        if (fencedServer === serverName) disconnected.push(candidate);
      },
      uninstallOAuthMCP: async (candidate, pluginKey) => {
        if (pluginKey === `mcp_${serverName}`) uninstalled.push(candidate);
      },
    });

    await deleteUserMCPServers(ownerId.toString(), deps);

    const expected = [ownerId, directViewerId, groupViewerId, externalViewerId].map(String).sort();
    expect([...new Set(fenced)].sort()).toEqual(expected);
    expect([...new Set(disconnected)].sort()).toEqual(expected);
    expect([...new Set(uninstalled)].sort()).toEqual(expected);
    expect(fenced).not.toContain(outsiderId.toString());
    expect(await count('MCPServer', { _id: mcpServerId })).toBe(0);
  });

  it('removes the server and reports the grant when the provider refuses a revocation', async () => {
    const ownerId = new mongoose.Types.ObjectId();
    const viewerId = new mongoose.Types.ObjectId();
    const { mcpServerId } = await seedUser(ownerId);
    const serverName = `acl-${ownerId}`;
    await share(mcpServerId, ownerId, PrincipalType.USER, viewerId);
    await authorize(viewerId, serverName);
    const revokeOAuthToken = jest.fn().mockRejectedValue(new Error('provider returned 503'));
    const { uninstallOAuthMCP } = createOAuthHost(revokeOAuthToken);
    const deps = createServerDeps({
      getServerConfig: async () => serverConfig,
      getUserPrincipals: (candidate) => methods.getUserPrincipals({ userId: candidate }),
      resolveAllowlists: async () => ({}),
      uninstallOAuthMCP,
    });
    const reported = jest.spyOn(logger, 'error');

    await deleteUserMCPServers(ownerId.toString(), deps);

    expect(revokeOAuthToken.mock.calls.map(([, token, type]) => [token, type])).toEqual([
      [`access-${viewerId}`, 'access'],
      [`refresh-${viewerId}`, 'refresh'],
    ]);
    expect(await count('Token', { userId: viewerId })).toBe(0);
    expect(await count('MCPServer', { _id: mcpServerId })).toBe(0);
    expect(reported).toHaveBeenCalledWith(
      expect.stringContaining(
        `${serverName} did not revoke the access and refresh token of user ${viewerId}`,
      ),
    );
  });

  it('fails closed, keeping the server, when a local token delete fails', async () => {
    const ownerId = new mongoose.Types.ObjectId();
    const viewerId = new mongoose.Types.ObjectId();
    const { mcpServerId } = await seedUser(ownerId);
    const serverName = `acl-${ownerId}`;
    await share(mcpServerId, ownerId, PrincipalType.USER, viewerId);
    await authorize(viewerId, serverName);
    let outage = true;
    const { uninstallOAuthMCP } = createOAuthHost(
      jest.fn().mockResolvedValue(undefined),
      async (query) => {
        if (outage) {
          throw new Error('mongo down');
        }
        return methods.deleteTokens(query);
      },
    );
    const deps = createServerDeps({
      getServerConfig: async () => serverConfig,
      getUserPrincipals: (candidate) => methods.getUserPrincipals({ userId: candidate }),
      resolveAllowlists: async () => ({}),
      uninstallOAuthMCP,
    });

    await expect(deleteUserMCPServers(ownerId.toString(), deps)).rejects.toThrow(
      'MCP OAuth cleanup failed',
    );
    expect(await count('MCPServer', { _id: mcpServerId })).toBe(1);
    expect(await count('AclEntry', { resourceId: mcpServerId })).toBe(2);
    expect(await count('Token', { userId: viewerId })).toBeGreaterThan(0);

    outage = false;
    await deleteUserMCPServers(ownerId.toString(), deps);
    expect(await count('MCPServer', { _id: mcpServerId })).toBe(0);
    expect(await count('Token', { userId: viewerId })).toBe(0);
  });

  it('holds every OAuth teardown fence until the server delete commits', async () => {
    const ownerId = new mongoose.Types.ObjectId();
    const viewerId = new mongoose.Types.ObjectId();
    const { mcpServerId } = await seedUser(ownerId);
    const serverName = `acl-${ownerId}`;
    await share(mcpServerId, ownerId, PrincipalType.USER, viewerId);
    await authorize(viewerId, serverName);
    const revokeOAuthToken = jest.fn().mockResolvedValue(undefined);
    const { flowManager, uninstallOAuthMCP } = createOAuthHost(revokeOAuthToken);
    const leaseIds = [ownerId, viewerId].map((id) => getMCPOAuthLeaseId(id.toString(), serverName));
    const { deps } = createDeps();
    const duringDelete: Array<number | null> = [];
    const persistedDuringDelete: Array<boolean> = [];
    const deleteMCPServersWithAcl = deps.deleteMCPServersWithAcl;

    await deleteUserMCPServers(ownerId.toString(), {
      ...deps,
      deleteMCPServersWithAcl: async (ids) => {
        for (const leaseId of leaseIds) {
          duringDelete.push(await flowManager.getLeaseGeneration(leaseId));
        }
        /** A callback persisting a new authorization takes the same fence and must not get it. */
        const lease = await flowManager.acquireLease(leaseIds[1], { waitMs: 0 });
        persistedDuringDelete.push(lease != null);
        await lease?.release();
        return deleteMCPServersWithAcl(ids);
      },
      mcpOAuth: {
        getServerConfig: async () => serverConfig,
        getUserPrincipals: (candidate) => methods.getUserPrincipals({ userId: candidate }),
        resolveAllowlists: async () => ({}),
        uninstallOAuthMCP,
      },
    });

    expect(duringDelete).toEqual([null, null]);
    expect(persistedDuringDelete).toEqual([false]);
    expect(await count('MCPServer', { _id: mcpServerId })).toBe(0);
    for (const leaseId of leaseIds) {
      expect(await flowManager.getLeaseGeneration(leaseId)).toEqual(expect.any(Number));
    }
    expect(MCPTokenStorage.isRefreshTeardownActive(viewerId.toString(), serverName)).toBe(false);
  });

  it('keeps the server when a held fence lapsed and another writer took it before the delete', async () => {
    const ownerId = new mongoose.Types.ObjectId();
    const viewerId = new mongoose.Types.ObjectId();
    const { mcpServerId } = await seedUser(ownerId);
    const serverName = `acl-${ownerId}`;
    await share(mcpServerId, ownerId, PrincipalType.USER, viewerId);
    await authorize(viewerId, serverName);
    const { flowManager, uninstallOAuthMCP } = createOAuthHost(
      jest.fn().mockResolvedValue(undefined),
    );
    const viewerLeaseId = getMCPOAuthLeaseId(viewerId.toString(), serverName);
    const deleteMCPServersWithAcl = jest.fn();
    const { deps } = createDeps();
    let lapsed = false;

    await expect(
      deleteUserMCPServers(ownerId.toString(), {
        ...deps,
        deleteMCPServersWithAcl,
        mcpOAuth: {
          getServerConfig: async () => serverConfig,
          getUserPrincipals: (candidate) => methods.getUserPrincipals({ userId: candidate }),
          resolveAllowlists: async () => ({}),
          uninstallOAuthMCP: async (candidate, pluginKey, appConfig, config, teardown) => {
            await uninstallOAuthMCP(candidate, pluginKey, appConfig, config, teardown);
            if (candidate !== viewerId.toString() || lapsed) {
              return;
            }
            /** The viewer's lease outlived its 15 minutes; a callback on another replica took it. */
            lapsed = true;
            const realNow = Date.now();
            const clock = jest.spyOn(Date, 'now').mockReturnValue(realNow + 16 * 60_000);
            try {
              const writer = await flowManager.acquireLease(viewerLeaseId, { waitMs: 0 });
              expect(writer).not.toBeNull();
              await writer?.release();
            } finally {
              clock.mockRestore();
            }
          },
        },
      }),
    ).rejects.toThrow('fence lapsed');

    expect(lapsed).toBe(true);
    expect(deleteMCPServersWithAcl).not.toHaveBeenCalled();
    expect(await count('MCPServer', { _id: mcpServerId })).toBe(1);
    expect(MCPTokenStorage.isRefreshTeardownActive(viewerId.toString(), serverName)).toBe(false);
  });

  it('releases every held fence when a teardown fails locally', async () => {
    const ownerId = new mongoose.Types.ObjectId();
    const viewerId = new mongoose.Types.ObjectId();
    const { mcpServerId } = await seedUser(ownerId);
    const serverName = `acl-${ownerId}`;
    await share(mcpServerId, ownerId, PrincipalType.USER, viewerId);
    await authorize(viewerId, serverName);
    const { flowManager, uninstallOAuthMCP } = createOAuthHost(
      jest.fn().mockResolvedValue(undefined),
      async () => {
        throw new Error('mongo down');
      },
    );
    const deps = createServerDeps({
      getServerConfig: async () => serverConfig,
      getUserPrincipals: (candidate) => methods.getUserPrincipals({ userId: candidate }),
      resolveAllowlists: async () => ({}),
      uninstallOAuthMCP,
    });

    await expect(deleteUserMCPServers(ownerId.toString(), deps)).rejects.toThrow();

    for (const id of [ownerId, viewerId]) {
      const leaseId = getMCPOAuthLeaseId(id.toString(), serverName);
      expect(await flowManager.getLeaseGeneration(leaseId)).toEqual(expect.any(Number));
      expect(MCPTokenStorage.isRefreshTeardownActive(id.toString(), serverName)).toBe(false);
    }
    expect(await count('MCPServer', { _id: mcpServerId })).toBe(1);
  });
});

describe('createUserDeletionAttempt', () => {
  it.each([
    ['ToolApprovalGrant', 'deleteMany', false],
    ['User', 'findOneAndDelete', true],
  ] as const)(
    'holds the deletion fence only when the account may be gone (%s.%s fails)',
    async (name, operation, held) => {
      const userId = new mongoose.Types.ObjectId().toString();
      await model('User').insertOne({ _id: new mongoose.Types.ObjectId(userId) });
      const startedAt = new Date();
      const attempt = createUserDeletionAttempt();
      await methods.beginAgentTriggerUserDeletion(userId, startedAt, attempt.id);
      const failure = jest.spyOn(mongoose.models[name], operation).mockImplementationOnce(() => {
        throw new Error('database unavailable');
      });

      await expect(
        attempt.commit(() => methods.deleteUserById(userId, { startedAt, attemptId: attempt.id })),
      ).rejects.toThrow('database unavailable');
      failure.mockRestore();
      await attempt.cancel({ userId, startedAt, deletionAttemptId: attempt.id }, methods);

      expect(await methods.isAgentTriggerUserDeletionOwner(userId, startedAt)).toBe(held);
    },
  );
});

const realPostgres = process.env.PG_TEST_URL ? describe : describe.skip;
realPostgres('attempt-scoped PostgreSQL account erasure', () => {
  const schema = `erasure_${randomUUID().replace(/-/g, '')}`;
  const config = { favorites: 'postgres', postgres: { connectionStringEnv: 'PG_TEST_URL' } };
  const options = {
    connectionString: process.env.PG_TEST_URL ?? '',
    max: 2,
    maxWaiting: 10,
    acquireTimeoutMs: 1000,
    queryTimeoutMs: 5000,
    idleTimeoutMs: 1000,
  };
  let admin: PostgresDatabase;
  let db: PostgresDatabase;
  beforeAll(async () => {
    admin = createPostgresDatabase(options);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(options.connectionString);
    url.searchParams.set('options', `-c search_path=${schema}`);
    options.connectionString = url.toString();
    db = createPostgresDatabase(options);
    await migratePostgres(db);
    await importFavorites(db, async function* () {}, {
      offline: true,
      verifiedEmpty: true,
      batchSize: 10,
    });
  });
  afterAll(async () => {
    await db.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.close();
  });
  async function setup() {
    const userId = new mongoose.Types.ObjectId().toString();
    const startedAt = new Date();
    const deletionAttemptId = randomUUID();
    await model('User').insertOne({
      _id: new mongoose.Types.ObjectId(userId),
      agentTriggerDeletionStartedAt: startedAt,
      agentTriggerDeletionAttemptId: deletionAttemptId,
    });
    const runtime = createFavoriteRuntime(
      methods,
      { PG_TEST_URL: options.connectionString },
      createPostgresFavoriteBackend,
    );
    await runtime.initialize(config);
    const { deps } = createDeps();
    const erasure = { ...deps, ...runtime.methods };
    const cancel = { ...methods, ...runtime.methods };
    const params = { userId, startedAt, deletionAttemptId };
    const favorite = { userId, itemType: 'tool', itemId: 'saved' } as const;
    await runtime.methods.addToolFavorite(favorite);
    return { runtime, erasure, cancel, params, favorite };
  }
  it('unfences a retained account after a later cascade failure, including after restart', async () => {
    const { runtime, erasure, cancel, params, favorite } = await setup();
    erasure.deleteSharedLinks = jest.fn().mockRejectedValue(new Error('shared links unavailable'));
    try {
      await expect(eraseUserData(params, erasure)).rejects.toThrow('shared links unavailable');
      expect(await count('User', { _id: new mongoose.Types.ObjectId(params.userId) })).toBe(1);
      await expect(runtime.methods.addToolFavorite(favorite)).rejects.toThrow('erasure');
      await cancelUserDataDeletion(params, cancel);
      await runtime.close();
      const restarted = createFavoriteRuntime(
        methods,
        { PG_TEST_URL: options.connectionString },
        createPostgresFavoriteBackend,
      );
      try {
        await restarted.initialize(config);
        await expect(restarted.methods.addToolFavorite(favorite)).resolves.toEqual({
          ok: true,
          added: true,
        });
        expect(await restarted.methods.getToolFavorites(params.userId)).toEqual([
          { itemType: 'tool', itemId: 'saved' },
        ]);
      } finally {
        await restarted.close();
      }
    } finally {
      await runtime.close();
    }
  });
  it.each(['deleted', 'other-attempt', 'mongo-error'] as const)(
    'keeps the marker when cancellation cannot prove ownership: %s',
    async (reason) => {
      const { runtime, erasure, cancel, params, favorite } = await setup();
      try {
        await eraseUserData(params, erasure);
        if (reason === 'deleted') await methods.deleteUserById(params.userId);
        if (reason === 'other-attempt')
          await model('User').updateOne(
            { _id: new mongoose.Types.ObjectId(params.userId) },
            { $set: { agentTriggerDeletionStartedAt: new Date(params.startedAt.getTime() + 1) } },
          );
        if (reason === 'mongo-error')
          jest
            .spyOn(mongoose.models.User.collection, 'findOne')
            .mockRejectedValueOnce(new Error('Mongo unavailable'));
        if (reason === 'mongo-error')
          await expect(cancelUserDataDeletion(params, cancel)).rejects.toThrow('Mongo unavailable');
        else await cancelUserDataDeletion(params, cancel);
        if (reason === 'mongo-error')
          expect(
            await methods.isAgentTriggerUserDeletionOwner(params.userId, params.startedAt),
          ).toBe(true);
        await expect(runtime.methods.addToolFavorite(favorite)).rejects.toThrow('erasure');
        await runtime.close();
        const restarted = createFavoriteRuntime(
          methods,
          { PG_TEST_URL: options.connectionString },
          createPostgresFavoriteBackend,
        );
        try {
          await restarted.initialize(config);
          await expect(restarted.methods.addToolFavorite(favorite)).rejects.toThrow('erasure');
        } finally {
          await restarted.close();
        }
      } finally {
        await runtime.close();
      }
    },
  );
  it('retains Mongo ownership through a PostgreSQL cancellation fault, then retries after restart', async () => {
    const { runtime, erasure, cancel, params, favorite } = await setup();
    try {
      await eraseUserData(params, erasure);
      await db.query(
        `CREATE FUNCTION reject_cancel() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'cancel unavailable'; END $$`,
      );
      await db.query(
        'CREATE TRIGGER reject_cancel BEFORE DELETE ON tool_favorite_erasure FOR EACH ROW EXECUTE FUNCTION reject_cancel()',
      );
      try {
        await expect(cancelUserDataDeletion(params, cancel)).rejects.toThrow('cancel unavailable');
      } finally {
        await db.query('DROP TRIGGER reject_cancel ON tool_favorite_erasure');
        await db.query('DROP FUNCTION reject_cancel()');
      }
      await expect(runtime.methods.addToolFavorite(favorite)).rejects.toThrow('erasure');
      expect(await methods.isAgentTriggerUserDeletionOwner(params.userId, params.startedAt)).toBe(
        true,
      );
      await runtime.close();
      const restarted = createFavoriteRuntime(
        methods,
        { PG_TEST_URL: options.connectionString },
        createPostgresFavoriteBackend,
      );
      try {
        await restarted.initialize(config);
        await cancelUserDataDeletion(params, { ...methods, ...restarted.methods });
        expect(await methods.isAgentTriggerUserDeletionOwner(params.userId, params.startedAt)).toBe(
          false,
        );
        await expect(restarted.methods.addToolFavorite(favorite)).resolves.toEqual({
          ok: true,
          added: true,
        });
      } finally {
        await restarted.close();
      }
    } finally {
      await runtime.close();
    }
  });
  it('retries Mongo release after PostgreSQL cleanup without losing the durable owner', async () => {
    const { runtime, erasure, cancel, params, favorite } = await setup();
    try {
      await eraseUserData(params, erasure);
      // Fail the real release write after the ownership read and PostgreSQL cancellation.
      jest
        .spyOn(mongoose.models.User.collection, 'updateOne')
        .mockRejectedValueOnce(new Error('Mongo release unavailable'));
      await expect(cancelUserDataDeletion(params, cancel)).rejects.toThrow(
        'Mongo release unavailable',
      );
      expect(await methods.isAgentTriggerUserDeletionOwner(params.userId, params.startedAt)).toBe(
        true,
      );
      await expect(runtime.methods.addToolFavorite(favorite)).resolves.toEqual({
        ok: true,
        added: true,
      });
      await cancelUserDataDeletion(params, cancel);
      expect(await methods.isAgentTriggerUserDeletionOwner(params.userId, params.startedAt)).toBe(
        false,
      );
    } finally {
      await runtime.close();
    }
  });
  it('tolerates a lost Mongo release acknowledgement after PostgreSQL cleanup', async () => {
    const { runtime, erasure, cancel, params, favorite } = await setup();
    try {
      await eraseUserData(params, erasure);
      cancel.cancelAgentTriggerUserDeletion = async (userId, startedAt) => {
        await methods.cancelAgentTriggerUserDeletion(userId, startedAt, params.deletionAttemptId);
        throw new Error('release acknowledgement lost');
      };
      await expect(cancelUserDataDeletion(params, cancel)).rejects.toThrow(
        'release acknowledgement lost',
      );
      await cancelUserDataDeletion(params, { ...methods, ...runtime.methods });
      await expect(runtime.methods.addToolFavorite(favorite)).resolves.toEqual({
        ok: true,
        added: true,
      });
    } finally {
      await runtime.close();
    }
  });
  it('makes concurrent cancellation idempotent without releasing a successor UUID', async () => {
    const { runtime, erasure, cancel, params, favorite } = await setup();
    try {
      await eraseUserData(params, erasure);
      const successor = randomUUID();
      await runtime.methods.deleteUserToolFavorites(params.userId, successor);
      await Promise.all([
        cancelUserDataDeletion(params, cancel),
        cancelUserDataDeletion(params, cancel),
      ]);
      await expect(runtime.methods.addToolFavorite(favorite)).rejects.toThrow('erasure');
      expect(
        (
          await db.query('SELECT attempt_id FROM tool_favorite_erasure WHERE user_id=$1', [
            params.userId,
          ])
        ).rows,
      ).toEqual([{ attempt_id: successor }]);
    } finally {
      await runtime.close();
    }
  });
  it('preserves a successor owner and UUID acquired after the ownership proof', async () => {
    const { runtime, erasure, cancel, params, favorite } = await setup();
    const successor = randomUUID();
    const nextStartedAt = new Date(params.startedAt.getTime() + 1);
    try {
      await eraseUserData(params, erasure);
      cancel.isAgentTriggerUserDeletionOwner = async (userId, startedAt) => {
        const owned = await methods.isAgentTriggerUserDeletionOwner(userId, startedAt);
        await methods.cancelAgentTriggerUserDeletion(userId, startedAt, params.deletionAttemptId);
        await methods.beginAgentTriggerUserDeletion(userId, nextStartedAt, successor);
        await runtime.methods.deleteUserToolFavorites(userId, successor);
        return owned;
      };
      await cancelUserDataDeletion(params, cancel);
      expect(await methods.isAgentTriggerUserDeletionOwner(params.userId, nextStartedAt)).toBe(
        true,
      );
      await expect(runtime.methods.addToolFavorite(favorite)).rejects.toThrow('erasure');
      expect(
        (
          await db.query('SELECT attempt_id FROM tool_favorite_erasure WHERE user_id=$1', [
            params.userId,
          ])
        ).rows,
      ).toEqual([{ attempt_id: successor }]);
    } finally {
      await runtime.close();
    }
  });
  it('keeps both fences when a final delete is pending or loses its acknowledgement', async () => {
    const { runtime, erasure, cancel, params, favorite } = await setup();
    const attempt = createUserDeletionAttempt();
    let releaseCommit!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    try {
      await eraseUserData(params, erasure);
      const committing = attempt.commit(async () => {
        await gate;
        await methods.deleteUserById(params.userId, {
          startedAt: params.startedAt,
          attemptId: params.deletionAttemptId,
        });
        throw new Error('delete acknowledgement lost');
      });
      await attempt.cancel(params, cancel);
      expect(await methods.isAgentTriggerUserDeletionOwner(params.userId, params.startedAt)).toBe(
        true,
      );
      await expect(runtime.methods.addToolFavorite(favorite)).rejects.toThrow('erasure');
      releaseCommit();
      await expect(committing).rejects.toThrow('delete acknowledgement lost');
      await attempt.cancel(params, cancel);
      await expect(runtime.methods.addToolFavorite(favorite)).rejects.toThrow('erasure');
    } finally {
      releaseCommit();
      await runtime.close();
    }
  });
  it('keeps both fences after a final delete throws without a known outcome', async () => {
    const { runtime, erasure, cancel, params, favorite } = await setup();
    const attempt = createUserDeletionAttempt();
    try {
      await eraseUserData(params, erasure);
      await expect(
        attempt.commit(async () => {
          throw new Error('delete outcome unknown');
        }),
      ).rejects.toThrow('delete outcome unknown');
      await attempt.cancel(params, cancel);
      expect(await methods.isAgentTriggerUserDeletionOwner(params.userId, params.startedAt)).toBe(
        true,
      );
      await expect(runtime.methods.addToolFavorite(favorite)).rejects.toThrow('erasure');
    } finally {
      await runtime.close();
    }
  });
  it('never cancels a permanent marker when no UUID was supplied', async () => {
    const { runtime, cancel, params, favorite } = await setup();
    try {
      await runtime.methods.deleteUserToolFavorites(params.userId);
      await cancelUserDataDeletion({ userId: params.userId, startedAt: params.startedAt }, cancel);
      await expect(runtime.methods.addToolFavorite(favorite)).rejects.toThrow('erasure');
    } finally {
      await runtime.close();
    }
  });
});
