import Keyv from 'keyv';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { AUTH_USER_DOC_BY_ID_PREFIX } from 'librechat-data-provider';
import { createMethods, createModels } from '@librechat/data-schemas';
import type { IUser } from '@librechat/data-schemas';
import type { Response } from 'express';
import { createDisplayNameHandler } from './name';

let mongo: MongoMemoryServer;
let User: mongoose.Model<IUser>;
let methods: ReturnType<typeof createMethods>;
let handler: ReturnType<typeof createDisplayNameHandler>;
const cache = new Keyv();
const res = { sendStatus: jest.fn(), json: jest.fn() };
const response = res as unknown as Response;
const enabled = { nameChange: { enabled: true } };
const user = { id: new mongoose.Types.ObjectId().toString() };
const originalMode = process.env.AUTH_USER_CACHE_MODE;

beforeAll(async () => {
  process.env.AUTH_USER_CACHE_MODE = 'on';
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  createModels(mongoose);
  User = mongoose.models.User as mongoose.Model<IUser>;
  methods = createMethods(mongoose, { getCache: () => cache });
});

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(methods, 'updateUser');
  handler = createDisplayNameHandler(methods.updateUser);
});

afterEach(() => jest.restoreAllMocks());

afterAll(async () => {
  if (originalMode === undefined) delete process.env.AUTH_USER_CACHE_MODE;
  else process.env.AUTH_USER_CACHE_MODE = originalMode;
  await mongoose.disconnect();
  await mongo?.stop();
});

const disabled = { nameChange: { enabled: false } };

it('denies writes when editing is explicitly disabled', async () => {
  await handler({ config: disabled, user, body: { name: 'New' } }, response);
  expect(res.sendStatus).toHaveBeenCalledWith(403);
  expect(methods.updateUser).not.toHaveBeenCalled();
});

it.each(['   ', 'x'.repeat(81), {}, 42, '<script>', 'a\nb', 'a\u202Eb'])(
  'rejects invalid input',
  async (name) => {
    await handler({ config: enabled, user, body: { name } }, response);
    expect(res.sendStatus).toHaveBeenCalledWith(400);
    expect(methods.updateUser).not.toHaveBeenCalled();
  },
);

it('persists the trimmed name for the authenticated account, retains expiry and evicts its cached identity', async () => {
  const expiresAt = new Date(Date.now() + 3_600_000);
  await User.create({ _id: user.id, email: 'self@example.com', name: 'Old', expiresAt });
  const other = await User.create({ email: 'other@example.com', name: 'Other' });
  const index = `${AUTH_USER_DOC_BY_ID_PREFIX}:${user.id}`;
  await cache.set(index, ['cached-self']);
  await cache.set('cached-self', { name: 'Old' });
  const body = { id: other.id, name: '  Zoë 李  ' };

  await handler({ config: {}, user, body }, response);

  expect(res.json).toHaveBeenCalledWith({ name: 'Zoë 李' });
  expect(await User.findById(user.id).lean()).toMatchObject({
    name: 'Zoë 李',
    nameUserSet: true,
    expiresAt,
  });
  expect(await User.findById(other.id).lean()).toMatchObject({ name: 'Other' });
  expect(await cache.get('cached-self')).toBeUndefined();
  expect(await cache.get(index)).toBeUndefined();

  await handler({ config: disabled, user, body: { name: 'Blocked' } }, response);
  expect(res.sendStatus).toHaveBeenCalledWith(403);
  const synced = await methods.updateProviderUser(user.id, { name: 'Directory name' });
  expect(synced?.name).toBe('Zoë 李');
});

it('requires authentication', async () => {
  await handler({ config: enabled, body: { name: 'New' } }, response);
  expect(res.sendStatus).toHaveBeenCalledWith(401);
  expect(methods.updateUser).not.toHaveBeenCalled();
});

it('reports an account removed before the write', async () => {
  const missing = { id: new mongoose.Types.ObjectId().toString() };
  await handler({ config: enabled, user: missing, body: { name: 'New' } }, response);
  expect(res.sendStatus).toHaveBeenCalledWith(404);
});

it('reports a failed write without returning its diagnostics', async () => {
  jest.spyOn(User, 'findOneAndUpdate').mockImplementationOnce(() => {
    throw new Error('private database diagnostic');
  });
  await handler({ config: enabled, user, body: { name: 'New' } }, response);
  expect(res.sendStatus).toHaveBeenCalledWith(500);
  expect(res.json).not.toHaveBeenCalled();
});
