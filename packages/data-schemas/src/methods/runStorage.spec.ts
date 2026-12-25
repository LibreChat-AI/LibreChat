import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IndexedModel } from '~/utils/retry';
import { checkIndexesOnly, collectionIndex, findMissingIndexes } from '~/utils/retry';
import { createMongoCheckpointRepository } from '~/checkpoints/mongo';
import { listHiddenUserFields, USER_VIEW } from '~/models/userView';
import { createRunStorageMethods } from './runStorage';
import { createTriggerRuns } from './triggerRun';
import { createIndexGate } from '~/utils/gate';
import { createModels } from '~/models';
import logger from '~/config/winston';

const checkpoints = {
  ttl: 60,
  checkpointCollectionName: 'saved',
  checkpointWritesCollectionName: 'saved_writes',
};
const methods = createRunStorageMethods(mongoose);
let server: MongoMemoryServer;

const things = () => mongoose.connection.collection('things');
const thing = (unique?: boolean): IndexedModel =>
  collectionIndex('things.name', things, { name: 1 }, unique ? { unique } : undefined);

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

afterEach(async () => {
  checkIndexesOnly(false);
  await mongoose.connection.db!.dropDatabase();
});

describe('the indexes of agent runs', () => {
  it('are named with their collection until they are built', async () => {
    const missing = await methods.findMissingRunStorage(checkpoints);
    expect(missing).toEqual(
      expect.arrayContaining([
        'ResourceLock {"expiresAt":1}',
        'AuditLog {"chainKey":1,"seq":1}',
        'chatpublicationrepairs.checkAfter {"checkAfter":1}',
        'generationWriteFences.expiredAt {"expiredAt":1}',
        'saved.checkpoint_expiry {"upserted_at":1}',
        'saved_writes.checkpoint_ownership {"lc_owner":1,"thread_id":1}',
      ]),
    );
    await methods.buildRunStorage(checkpoints);
    expect(await methods.findMissingRunStorage(checkpoints)).toEqual([]);
  });

  it('leave out the checkpoints of a deployment that keeps them in memory', async () => {
    await methods.buildRunStorage();
    expect(await methods.findMissingRunStorage()).toEqual([]);
    expect(await methods.findMissingRunStorage(checkpoints)).not.toEqual([]);
  });

  it('are all built although one cannot be', async () => {
    await mongoose.connection.collection('auditlogs').insertMany([
      { chainKey: 'a', seq: 1 },
      { chainKey: 'a', seq: 1 },
    ]);
    await methods.buildRunStorage(checkpoints);
    expect(await methods.findMissingRunStorage(checkpoints)).toEqual([
      'AuditLog {"chainKey":1,"seq":1}',
    ]);
  });

  it('are what the checkpoints build where one process does everything', async () => {
    const repository = createMongoCheckpointRepository(checkpoints);
    expect(await repository.setup()).toEqual([]);
    await repository.setupOwnershipIndexes();
    const missing = await methods.findMissingRunStorage(checkpoints);
    expect(missing.filter((name) => name.startsWith('saved'))).toEqual([]);
  });
});

describe('the run indexes that earlier releases declared', () => {
  const runs = () => mongoose.models.ScheduleRun.collection;
  const names = async () => (await runs().indexes()).map(({ name }) => name);

  it('are left alone by a process that may not change indexes, and dropped by the other', async () => {
    await methods.buildRunStorage();
    const old = await runs().createIndex({ scheduleId: 1, scheduledFor: 1 }, { unique: true });
    const drop = jest.spyOn(runs(), 'dropIndex');
    const error = jest.spyOn(logger, 'error').mockReturnValue(logger);
    try {
      checkIndexesOnly();
      expect(await createTriggerRuns(mongoose).prepare()).toBe(false);
      expect(drop).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(expect.stringContaining('until the web process'));
      expect(await names()).toContain(old);

      checkIndexesOnly(false);
      await methods.buildRunStorage();
      expect(await names()).not.toContain(old);
    } finally {
      drop.mockRestore();
      error.mockRestore();
    }
  });
});

describe('a process that may not build indexes', () => {
  it('is refused at the gate until another has built them', async () => {
    checkIndexesOnly();
    const ready = createIndexGate(() => thing());
    await expect(ready()).rejects.toThrow('things.name has no index {"name":1}');
    expect(await mongoose.connection.db!.listCollections({ name: 'things' }).toArray()).toEqual([]);
    await things().createIndex({ name: 1 });
    await ready();
  });

  it('does not take an index that allows doubles for a unique one', async () => {
    await things().createIndex({ name: 1 });
    expect(await findMissingIndexes(thing(true))).toEqual(['{"name":1}']);
    expect(await findMissingIndexes(thing())).toEqual([]);
  });
});

describe('the view of the users', () => {
  const secrets = {
    password: 'hash',
    totpSecret: 'totp',
    backupCodes: [{ codeHash: 'code' }],
    refreshToken: [{ refreshToken: 'session' }],
  };
  const readUser = () => mongoose.models.User.collection.findOne({ email: 'a@b.c' });
  /** What MongoDB answers to a login without the right to read `users`. */
  const refuseUsers = () =>
    jest
      .spyOn(mongoose.connection.db!, 'command')
      .mockRejectedValueOnce(Object.assign(new Error('not authorized'), { code: 13 }));

  afterEach(() => {
    mongoose.deleteModel('User');
    createModels(mongoose);
  });

  it('hides every secret and keeps what says that an account is being deleted', () => {
    const hidden = listHiddenUserFields();
    expect(hidden).toEqual(
      expect.arrayContaining([
        ...Object.keys(secrets),
        'pendingTotpSecret',
        'pendingBackupCodes',
        'twoFactorAcknowledgementNonceHash',
        'twoFactorFinalizationNonceHash',
      ]),
    );
    expect(hidden).not.toContain('agentTriggerDeletionStartedAt');
    expect(hidden).not.toContain('subagentAdmissionFences');
  });

  it('is what a login reads that is refused the users', async () => {
    const agentTriggerDeletionStartedAt = new Date();
    const user = { email: 'a@b.c', name: 'Ada', agentTriggerDeletionStartedAt };
    await mongoose.connection.collection('users').insertOne({ ...user, ...secrets });
    refuseUsers();
    await methods.useRunUsers();
    expect(await methods.findMissingRunStorage(checkpoints)).toContain(USER_VIEW);
    await methods.buildRunStorage(checkpoints);
    await methods.buildRunStorage(checkpoints);
    expect(await methods.findMissingRunStorage(checkpoints)).toEqual([]);
    expect(await readUser()).toEqual({ _id: expect.anything(), ...user });
  });

  it('is not used by a login that may read the users', async () => {
    await methods.useRunUsers();
    expect(mongoose.models.User.collection.name).toBe('users');
    expect(await methods.findMissingRunStorage()).not.toContain(USER_VIEW);
  });

  it('gets the fields of this version if an older one is there', async () => {
    await mongoose.connection.collection('users').insertOne({ email: 'a@b.c', ...secrets });
    const pipeline = [{ $project: { password: 0 } }];
    await mongoose.connection.db!.createCollection(USER_VIEW, { viewOn: 'users', pipeline });
    await methods.buildRunStorage();
    refuseUsers();
    await methods.useRunUsers();
    expect(await readUser()).toEqual({ _id: expect.anything(), email: 'a@b.c' });
  });
});
