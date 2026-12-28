import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { PluginAuthMethods } from './pluginAuth';
import { createPluginAuthMethods } from './pluginAuth';
import { createModels } from '~/models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let mongoServer: InstanceType<typeof MongoMemoryServer>;
let methods: PluginAuthMethods;

const userId = new mongoose.Types.ObjectId().toString();
const key = { userId, pluginKey: 'web_search', authField: 'API_KEY' };

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  createModels(mongoose);
  methods = createPluginAuthMethods(mongoose);
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  await mongoose.models.PluginAuth.deleteMany({});
});

describe('updatePluginAuth', () => {
  it('creates the credential when missing and returns it', async () => {
    const created = await methods.updatePluginAuth({ ...key, value: 'first' });

    expect(created).toMatchObject({ ...key, value: 'first' });
    expect(await mongoose.models.PluginAuth.countDocuments(key)).toBe(1);
  });

  it('updates the existing credential in place instead of inserting another', async () => {
    const created = await methods.updatePluginAuth({ ...key, value: 'first' });
    const updated = await methods.updatePluginAuth({ ...key, value: 'second' });

    expect(updated?._id?.toString()).toBe(created?._id?.toString());
    expect(updated?.value).toBe('second');
    expect(await mongoose.models.PluginAuth.countDocuments(key)).toBe(1);
  });
});

describe('deletePluginAuth', () => {
  const serverA = { userId, pluginKey: 'mcp_server-a', authField: 'API_KEY' };
  const serverB = { userId, pluginKey: 'mcp_server-b', authField: 'API_KEY' };

  it('deletes only the named plugin field when a pluginKey is given', async () => {
    await methods.updatePluginAuth({ ...serverA, value: 'a' });
    await methods.updatePluginAuth({ ...serverB, value: 'b' });

    const result = await methods.deletePluginAuth(serverA);

    expect(result.deletedCount).toBe(1);
    expect(await mongoose.models.PluginAuth.countDocuments(serverA)).toBe(0);
    expect(await mongoose.models.PluginAuth.countDocuments(serverB)).toBe(1);
  });

  it('removes every stored copy of the named plugin field', async () => {
    await mongoose.models.PluginAuth.create([
      { ...serverA, value: 'first' },
      { ...serverA, value: 'second' },
      { ...serverB, value: 'b' },
    ]);

    await methods.deletePluginAuth(serverA);

    expect(await mongoose.models.PluginAuth.countDocuments(serverA)).toBe(0);
    expect(await mongoose.models.PluginAuth.countDocuments(serverB)).toBe(1);
  });

  it('removes one entry at most when only the field is named', async () => {
    await methods.updatePluginAuth({ ...serverA, value: 'a' });
    await methods.updatePluginAuth({ ...serverB, value: 'b' });

    await methods.deletePluginAuth({ userId, authField: 'API_KEY' });

    expect(await mongoose.models.PluginAuth.countDocuments({ userId })).toBe(1);
  });

  it('keeps deleting by field alone when no pluginKey is given', async () => {
    await methods.updatePluginAuth({ ...serverA, value: 'a' });

    const result = await methods.deletePluginAuth({ userId, authField: 'API_KEY' });

    expect(result.deletedCount).toBe(1);
    expect(await mongoose.models.PluginAuth.countDocuments({ userId })).toBe(0);
  });
});
