import mongoose from 'mongoose';
import { ErrorTypes } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { createKeyMethods as CreateKeyMethods } from './key';
import type * as Crypto from '~/crypto';

process.env.CREDS_KEY = 'a'.repeat(64);
process.env.CREDS_IV = 'b'.repeat(32);

let mongoServer: MongoMemoryServer;
let methods: ReturnType<typeof CreateKeyMethods>;
let crypto: typeof Crypto;
const userId = new mongoose.Types.ObjectId().toString();

beforeAll(async () => {
  crypto = await import('~/crypto');
  const { createKeyMethods } = await import('./key');
  const { createModels } = await import('../models');
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  methods = createKeyMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  await mongoose.models.Key.deleteMany({});
});

const stored = async (name: string) =>
  (await mongoose.models.Key.findOne({ userId, name }).lean()) as unknown as { value: string };

describe('user provider keys', () => {
  it('writes the random-IV v3 format by default and reads it back', async () => {
    await methods.updateUserKey({ userId, name: 'openAI', value: 'sk-test' });
    await methods.updateUserKey({ userId, name: 'anthropic', value: 'sk-test' });
    const first = await stored('openAI');
    const second = await stored('anthropic');
    expect(first.value).toMatch(/^v3:[0-9a-f]{32}:[0-9a-f]+$/);
    expect(first.value).not.toBe(second.value);
    await expect(methods.getUserKey({ userId, name: 'openAI' })).resolves.toBe('sk-test');
  });

  it('reads only active keys for discovery even before the TTL monitor removes an expired key', async () => {
    await methods.updateUserKey({
      userId,
      name: 'openAI',
      value: JSON.stringify({ apiKey: 'fixture-key' }),
      expiresAt: new Date(Date.now() + 60_000),
    });
    await expect(
      methods.getUserKeyValues({ userId, name: 'openAI', activeOnly: true }),
    ).resolves.toEqual({ apiKey: 'fixture-key' });
    await mongoose.models.Key.updateOne({ userId, name: 'openAI' }, { expiresAt: new Date(0) });
    await expect(
      methods.getUserKeyValues({ userId, name: 'openAI', activeOnly: true }),
    ).rejects.toThrow(ErrorTypes.NO_USER_KEY);
  });

  it('writes the fixed-IV format only when writeFormat is legacy', async () => {
    await methods.updateUserKey({
      userId,
      name: 'openAI',
      value: 'sk-test',
      writeFormat: 'legacy',
    });
    const row = await stored('openAI');
    expect(row.value).toMatch(/^[0-9a-f]+$/);
    await expect(methods.getUserKey({ userId, name: 'openAI' })).resolves.toBe('sk-test');
  });

  it('still reads legacy values written by earlier releases', async () => {
    await mongoose.models.Key.create({
      userId,
      name: 'google',
      value: await crypto.encrypt(JSON.stringify({ apiKey: 'legacy-key' })),
    });
    await expect(methods.getUserKeyValues({ userId, name: 'google' })).resolves.toEqual({
      apiKey: 'legacy-key',
    });
  });
});

describe('deleteUserKey', () => {
  it('removes every stored copy of the named key and leaves other keys', async () => {
    const otherUserId = new mongoose.Types.ObjectId().toString();
    const copy = { userId, name: 'openAI', value: 'stored' };
    await mongoose.models.Key.create([copy, copy, { ...copy, userId: otherUserId }]);
    await methods.updateUserKey({ userId, name: 'google', value: 'sk-test' });

    await methods.deleteUserKey({ userId, name: 'openAI' });

    await expect(methods.getUserKeyExpiry({ userId, name: 'openAI' })).resolves.toEqual({
      expiresAt: null,
    });
    await expect(methods.getUserKey({ userId, name: 'google' })).resolves.toBe('sk-test');
    expect(await mongoose.models.Key.countDocuments({ userId: otherUserId })).toBe(1);
  });
});

describe('a process that opens no keys itself', () => {
  it('has each asked for, and reads none', async () => {
    const { createKeyMethods } = await import('./key');
    await methods.updateUserKey({ userId, name: 'openAI', value: 'sk-test' });
    const read = jest.fn(async () => JSON.stringify({ apiKey: 'asked' }));
    let reader: typeof read | undefined = read;
    const remote = createKeyMethods(mongoose, { getRemoteKeyReader: () => reader });

    await expect(
      remote.getUserKeyValues({ userId, name: 'openAI', activeOnly: true }),
    ).resolves.toEqual({ apiKey: 'asked' });
    expect(read).toHaveBeenCalledWith({ userId, name: 'openAI', activeOnly: true });

    /** The same methods, outside a run that was handed over. */
    reader = undefined;
    await expect(remote.getUserKey({ userId, name: 'openAI' })).resolves.toBe('sk-test');
  });
});

describe('user key indexes', () => {
  it('reads a user key by user and name through an index', async () => {
    await mongoose.models.Key.syncIndexes();
    await methods.updateUserKey({ userId, name: 'openAI', value: 'sk-test' });

    const plan = await mongoose.models.Key.find({ userId, name: 'openAI' }).explain();

    expect(JSON.stringify(plan)).toContain('"IXSCAN"');
  });
});
