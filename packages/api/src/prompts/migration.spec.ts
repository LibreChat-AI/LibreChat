import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods } from '@librechat/data-schemas';
import {
  AccessRoleIds,
  PrincipalType,
  PrincipalModel,
  ResourceType,
} from 'librechat-data-provider';
import type { IPromptGroupDocument } from '@librechat/data-schemas';
import type { Model } from 'mongoose';
import { checkPromptPermissionsMigration } from './migration';
import { ensureCollectionExists } from '../db/utils';

let mongo: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
let PromptGroupModel: Model<IPromptGroupDocument>;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
  await methods.seedDefaultRoles();
  PromptGroupModel = mongoose.models.PromptGroup as Model<IPromptGroupDocument>;
});

afterEach(async () => {
  await mongoose.models.PromptGroup.deleteMany({});
  await mongoose.models.AclEntry.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

function runCheck() {
  return checkPromptPermissionsMigration({ methods, mongoose, PromptGroupModel });
}

describe('checkPromptPermissionsMigration', () => {
  it('creates required collections when the database cannot list them', async () => {
    const db = mongoose.connection.db!;
    const name = 'migration_test';
    const listing = jest.spyOn(db, 'listCollections').mockImplementation(() => {
      throw new Error('Listing unavailable');
    });
    try {
      await ensureCollectionExists(db, name);
      const create = jest
        .spyOn(db, 'createCollection')
        .mockRejectedValue(new Error('Creation failed'));
      try {
        await ensureCollectionExists(db, name);
        await expect(ensureCollectionExists(db, 'another_collection')).rejects.toThrow(
          'Creation failed',
        );
      } finally {
        create.mockRestore();
      }
    } finally {
      listing.mockRestore();
    }
    expect(await db.listCollections({ name }).toArray()).toHaveLength(1);
  });

  it('counts legacy groups when an empty collection allows reads but denies metadata and creation', async () => {
    const db = mongoose.connection.db!;
    await db.createCollection('chatprojects');
    await PromptGroupModel.create({
      name: 'Legacy group',
      author: new Types.ObjectId(),
      authorName: 'Author',
      productionId: new Types.ObjectId(),
    });

    const denied = Object.assign(new Error('Unauthorized'), { code: 13 });
    jest.spyOn(db, 'listCollections').mockImplementation(() => {
      throw denied;
    });
    jest.spyOn(db, 'createCollection').mockRejectedValue(denied);
    jest.spyOn(mongoose.mongo.Collection.prototype, 'indexes').mockRejectedValue(denied);

    expect((await runCheck()).totalToMigrate).toBe(1);
    await expect(ensureCollectionExists(db, 'chatprojects')).rejects.toBe(denied);
  });

  it('counts a native group without a USER ACL entry', async () => {
    const group = await PromptGroupModel.create({
      name: 'Native group',
      author: new Types.ObjectId(),
      authorName: 'Author',
      productionId: new Types.ObjectId(),
    });

    const result = await runCheck();

    expect(result.totalToMigrate).toBe(1);
    expect(result.privateGroups).toBe(1);
    expect(result.details?.privateGroups).toEqual([
      { name: 'Native group', _id: group._id.toString(), category: 'uncategorized' },
    ]);
  });

  it('does not count a Langfuse-source group', async () => {
    await PromptGroupModel.create({
      name: 'Langfuse group',
      author: new Types.ObjectId(),
      authorName: 'Langfuse Sync',
      source: 'langfuse',
      sourcePromptName: 'langfuse-prompt',
      sourceProjectId: 'project-1',
      sourceDestination: 'destination-1',
    });

    const result = await runCheck();

    expect(result.totalToMigrate).toBe(0);
    expect(result.details).toBeUndefined();
  });

  it('counts a legacy group with no source field, inserted without the schema default', async () => {
    const db = mongoose.connection.db;
    if (!db) {
      throw new Error('No database connection');
    }
    const inserted = await db.collection('promptgroups').insertOne({
      name: 'Legacy group',
      author: new Types.ObjectId(),
      authorName: 'Legacy author',
    });
    const stored = await db
      .collection('promptgroups')
      .findOne({ _id: inserted.insertedId }, { projection: { source: 1 } });
    expect(stored).not.toHaveProperty('source');

    const result = await runCheck();

    expect(result.totalToMigrate).toBe(1);
    expect(result.details?.privateGroups).toEqual([
      { name: 'Legacy group', _id: inserted.insertedId.toString(), category: 'uncategorized' },
    ]);
  });

  it('excludes a native group that already has a USER ACL entry', async () => {
    const author = new Types.ObjectId();
    const group = await PromptGroupModel.create({
      name: 'Migrated group',
      author,
      authorName: 'Author',
      productionId: new Types.ObjectId(),
    });
    const ownerRole = await methods.findRoleByIdentifier(AccessRoleIds.PROMPTGROUP_OWNER);
    await mongoose.models.AclEntry.create({
      principalType: PrincipalType.USER,
      principalId: author,
      principalModel: PrincipalModel.USER,
      resourceType: ResourceType.PROMPTGROUP,
      resourceId: group._id,
      roleId: ownerRole?._id,
      grantedBy: author,
    });

    const result = await runCheck();

    expect(result.totalToMigrate).toBe(0);
  });
});
