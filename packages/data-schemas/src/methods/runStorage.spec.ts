import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IndexedModel } from '~/utils/retry';
import { checkIndexesOnly, collectionIndex, findMissingIndexes } from '~/utils/retry';
import { listHiddenUserFields, mergeHidden, USER_VIEW } from '~/models/userView';
import { createMongoCheckpointRepository } from '~/checkpoints/mongo';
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
    expect(await methods.findMissingRunStorage(checkpoints)).toContain(`the view ${USER_VIEW}`);
    await methods.buildRunStorage(checkpoints);
    await methods.buildRunStorage(checkpoints);
    expect(await methods.findMissingRunStorage(checkpoints)).toEqual([]);
    expect(await readUser()).toEqual({ _id: expect.anything(), ...user });
  });

  it('is not used by a login that may read the users', async () => {
    await methods.useRunUsers();
    expect(mongoose.models.User.collection.name).toBe('users');
    expect((await methods.findMissingRunStorage()).join()).not.toContain(USER_VIEW);
  });

  const create = (pipeline: object[], viewOn = 'users') =>
    mongoose.connection.db!.createCollection(USER_VIEW, { viewOn, pipeline });
  const hide = (...names: string[]) => [
    { $project: Object.fromEntries(names.map((name) => [name, 0])) },
  ];
  /** The user that a run finds once the web process has started over the view. */
  const rebuild = async (user: object) => {
    await mongoose.connection
      .collection('users')
      .insertOne({ email: 'a@b.c', ...secrets, ...user });
    await methods.buildRunStorage();
    refuseUsers();
    await methods.useRunUsers();
    expect((await methods.findMissingRunStorage()).join()).not.toContain(USER_VIEW);
    return readUser();
  };

  it('gets the fields of this version if an older one is there', async () => {
    await create(hide('password'));
    expect(await rebuild({})).toEqual({ _id: expect.anything(), email: 'a@b.c' });
  });

  it('keeps what a later version leaves out', async () => {
    await create(hide('password', 'recoveryKey', 'personal.pin'));
    const user = await rebuild({ recoveryKey: 'key', personal: { pin: 1, memories: true } });
    expect(user).toEqual({
      _id: expect.anything(),
      email: 'a@b.c',
      personal: { memories: true },
    });
  });

  it('is not written again where it leaves out enough', async () => {
    await methods.buildRunStorage();
    const command = jest.spyOn(mongoose.connection.db!, 'command');
    await methods.buildRunStorage();
    const changed = command.mock.calls.filter(([asked]) => 'collMod' in asked);
    command.mockRestore();
    expect(changed).toEqual([]);
  });

  it.each([
    ['already leaves out a field inside of one', ['a', 'b'], ['b.c'], ['a', 'b']],
    ['already leaves out a field with all inside it', ['a', 'b.c'], ['b'], ['a', 'b']],
    ['left out a field that runs need now', ['a'], ['need', 'b'], ['a', 'b']],
    ['left out all that surrounds such a field', ['a'], ['deep', 'b'], ['a', 'b']],
  ])('is accepted by MongoDB where it %s', async (_case, own, inherited, expected) => {
    const merged = mergeHidden(own, inherited, ['need', 'deep.need']);
    expect(merged.sort()).toEqual(expected);
    await create(hide(...merged));
    await expect(create(hide('b', 'b.c'), 'things')).rejects.toThrow();
  });

  it('shows again what this version needs', async () => {
    const kept = 'agentTriggerDeletionStartedAt';
    const at = new Date();
    await create(hide('password', kept));
    expect(await rebuild({ [kept]: at })).toMatchObject({ [kept]: at });
  });

  it.each([
    ['nothing is left out', []],
    ['other stages follow', [...hide('password'), { $limit: 1 }]],
    ['fields are picked', [{ $project: { email: 1 } }]],
    ['fields are made', [{ $set: { email: 'none' } }]],
  ])('is written as this version has it where %s', async (_case, pipeline) => {
    await create(pipeline);
    expect(await rebuild({})).toEqual({ _id: expect.anything(), email: 'a@b.c' });
  });

  /** Amazon DocumentDB has views and cannot change one. */
  const refuseChanges = () => {
    const db = mongoose.connection.db!;
    const run = db.command.bind(db);
    return jest.spyOn(db, 'command').mockImplementation((asked, options) => {
      if (!('collMod' in asked)) return run(asked, options);
      const message = 'Feature not supported: Views';
      return Promise.reject(new mongoose.mongo.MongoServerError({ code: 303, message }));
    });
  };

  it('is made again where the database cannot change a view', async () => {
    const command = refuseChanges();
    try {
      await create(hide('password', 'recoveryKey'));
      const user = await rebuild({ recoveryKey: 'key' });
      expect(user).toEqual({ _id: expect.anything(), email: 'a@b.c' });
      expect(command.mock.calls.filter(([asked]) => 'collMod' in asked)).toHaveLength(1);
    } finally {
      command.mockRestore();
    }
  });

  it('keeps all that was left out when another server makes the view in between', async () => {
    const db = mongoose.connection.db!;
    await create(hide('password', 'recoveryKey'));
    const command = refuseChanges();
    const drop = db.dropCollection.bind(db);
    const dropped = jest.spyOn(db, 'dropCollection').mockImplementationOnce(async (name) => {
      const done = await drop(name);
      await create(hide(...listHiddenUserFields()));
      return done;
    });
    try {
      const user = await rebuild({ recoveryKey: 'key' });
      expect(user).toEqual({ _id: expect.anything(), email: 'a@b.c' });
      expect(dropped).toHaveBeenCalledTimes(2);
    } finally {
      dropped.mockRestore();
      command.mockRestore();
    }
  });

  it('keeps what a later version made after an earlier one had read the old view', async () => {
    const db = mongoose.connection.db!;
    const run = db.command.bind(db);
    await create(hide('password'));
    const command = refuseChanges();
    const refuse = command.getMockImplementation()!;
    command.mockImplementation(async (asked, options) => {
      if (!('collMod' in asked)) return run(asked, options);
      await db.dropCollection(USER_VIEW);
      await create(hide(...listHiddenUserFields(), 'recoveryKey'));
      return refuse(asked, options);
    });
    const dropped = jest.spyOn(db, 'dropCollection');
    try {
      const user = await rebuild({ recoveryKey: 'key' });
      expect(user).toEqual({ _id: expect.anything(), email: 'a@b.c' });
      expect(dropped).toHaveBeenCalledTimes(1);
    } finally {
      dropped.mockRestore();
      command.mockRestore();
    }
  });

  it('stays when other servers put theirs in its place every time', async () => {
    const error = jest.spyOn(logger, 'error').mockReturnValue(logger);
    const db = mongoose.connection.db!;
    await create(hide('password'));
    const command = refuseChanges();
    const drop = db.dropCollection.bind(db);
    const dropped = jest.spyOn(db, 'dropCollection').mockImplementation(async (name) => {
      const done = await drop(name);
      await create(hide('password'));
      return done;
    });
    try {
      await methods.buildRunStorage();
      expect(error).toHaveBeenCalled();
      expect(await db.listCollections({ name: USER_VIEW }).toArray()).toHaveLength(1);
    } finally {
      dropped.mockRestore();
      command.mockRestore();
      error.mockRestore();
    }
  });

  it('is renewed although it looks like a collection for a moment', async () => {
    const db = mongoose.connection.db!;
    await create(hide('password'));
    const command = refuseChanges();
    const listed = jest.spyOn(db, 'listCollections').mockImplementationOnce((() => ({
      toArray: async () => [{ name: USER_VIEW, type: 'collection' }],
    })) as unknown as typeof db.listCollections);
    try {
      expect(await rebuild({})).toEqual({ _id: expect.anything(), email: 'a@b.c' });
    } finally {
      listed.mockRestore();
      command.mockRestore();
    }
  });

  it('is made when another server drops the old one in between', async () => {
    const db = mongoose.connection.db!;
    await create(hide('password'));
    const command = refuseChanges();
    const list = db.listCollections.bind(db);
    const listed = jest.spyOn(db, 'listCollections').mockImplementationOnce(((
      ...args: Parameters<typeof db.listCollections>
    ) => ({
      toArray: async () => {
        await db.dropCollection(USER_VIEW);
        return list(...args).toArray();
      },
    })) as unknown as typeof db.listCollections);
    try {
      expect(await rebuild({})).toEqual({ _id: expect.anything(), email: 'a@b.c' });
    } finally {
      listed.mockRestore();
      command.mockRestore();
    }
  });

  it('never takes the place of a collection, where the database cannot change a view', async () => {
    const error = jest.spyOn(logger, 'error').mockReturnValue(logger);
    await mongoose.connection.collection(USER_VIEW).insertOne({ kept: true });
    const command = refuseChanges();
    try {
      await methods.buildRunStorage();
      expect(error).toHaveBeenCalled();
      expect(await mongoose.connection.collection(USER_VIEW).countDocuments()).toBe(1);
    } finally {
      command.mockRestore();
      error.mockRestore();
    }
  });

  it('says so as an error when it cannot be written', async () => {
    const error = jest.spyOn(logger, 'error').mockReturnValue(logger);
    await mongoose.connection.db!.createCollection(USER_VIEW);
    try {
      await methods.buildRunStorage();
      const text = expect.stringContaining(`${USER_VIEW} was not created or updated`);
      expect(error).toHaveBeenCalledWith(text, expect.any(Error));
      refuseUsers();
      await methods.useRunUsers();
      const missing = await methods.findMissingRunStorage();
      expect(missing[0]).toContain(`the current view ${USER_VIEW} (`);
    } finally {
      error.mockRestore();
    }
  });
});
