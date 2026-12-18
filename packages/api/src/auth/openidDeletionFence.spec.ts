import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import {
  isAuthUserDeletionFenced,
  withAuthUserDeletionFence,
  AUTH_USER_DELETION_FENCE_FIELD,
} from './userDocCache';
import { findOpenIDUser } from './openid';

/**
 * The OpenID bearer strategy admits a user from the document `findOpenIDUser` returns, so the
 * hidden deletion fence must reach every read that lookup can make, against the real schema.
 */

const ISSUER = 'https://issuer.example.com';

let mongoServer: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
let previousIssuer: string | undefined;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
  previousIssuer = process.env.OPENID_ISSUER;
  process.env.OPENID_ISSUER = ISSUER;
});

afterAll(async () => {
  if (previousIssuer === undefined) {
    delete process.env.OPENID_ISSUER;
  } else {
    process.env.OPENID_ISSUER = previousIssuer;
  }
  await mongoose.disconnect();
  await mongoServer?.stop();
});

afterEach(async () => {
  await mongoose.models.User.deleteMany({});
});

async function createUser(fields: Record<string, unknown>): Promise<string> {
  const doc = await mongoose.models.User.create({
    email: `openid-${new mongoose.Types.ObjectId().toString()}@example.com`,
    role: 'USER',
    ...fields,
  });
  return doc._id.toString();
}

async function fence(userId: string): Promise<void> {
  await mongoose.models.User.updateOne(
    { _id: userId },
    { $set: { agentTriggerDeletionStartedAt: new Date() } },
  );
}

function fencedFinder() {
  const findUser = jest.fn(methods.findUser);
  return { findUser, fenced: withAuthUserDeletionFence(findUser) };
}

describe('withAuthUserDeletionFence with findOpenIDUser', () => {
  it('loads the fence that a plain user read leaves out', async () => {
    const userId = await createUser({
      provider: 'openid',
      openidId: 'sub-1',
      openidIssuer: ISSUER,
    });
    await fence(userId);

    const plain = await findOpenIDUser({
      findUser: methods.findUser,
      openidId: 'sub-1',
      openidIssuer: ISSUER,
    });
    expect(plain.user?.agentTriggerDeletionStartedAt).toBeUndefined();

    const { findUser, fenced } = fencedFinder();
    const result = await findOpenIDUser({
      findUser: fenced,
      openidId: 'sub-1',
      openidIssuer: ISSUER,
    });

    expect(result.user?._id.toString()).toBe(userId);
    expect(isAuthUserDeletionFenced(result.user!)).toBe(true);
    expect(findUser).toHaveBeenCalledTimes(1);
  });

  it('admits an unfenced user from the same single read', async () => {
    await createUser({ provider: 'openid', openidId: 'sub-2', openidIssuer: ISSUER });
    const { findUser, fenced } = fencedFinder();

    const result = await findOpenIDUser({
      findUser: fenced,
      openidId: 'sub-2',
      openidIssuer: ISSUER,
    });

    expect(result.user).toMatchObject({ openidId: 'sub-2', role: 'USER' });
    expect(isAuthUserDeletionFenced(result.user!)).toBe(false);
    expect(findUser).toHaveBeenCalledTimes(1);
  });

  it('carries the fence through the legacy issuer reads a lookup chains', async () => {
    const userId = await createUser({ provider: 'openid', openidId: 'sub-legacy' });
    await fence(userId);
    const { findUser, fenced } = fencedFinder();

    const result = await findOpenIDUser({
      findUser: fenced,
      openidId: 'sub-legacy',
      openidIssuer: ISSUER,
    });

    expect(result.user?._id.toString()).toBe(userId);
    expect(isAuthUserDeletionFenced(result.user!)).toBe(true);
    expect(findUser.mock.calls.length).toBeGreaterThan(1);
    expect(
      findUser.mock.calls.every(([, fields]) => fields === AUTH_USER_DELETION_FENCE_FIELD),
    ).toBe(true);
  });

  it('carries the fence through the verified email fallback', async () => {
    const email = 'fallback@example.com';
    const userId = await createUser({ email, provider: 'openid' });
    await fence(userId);
    const { fenced } = fencedFinder();

    const result = await findOpenIDUser({
      findUser: fenced,
      openidId: 'sub-new',
      openidIssuer: ISSUER,
      email,
      emailVerified: true,
    });

    expect(result).toMatchObject({ migration: true, error: null });
    expect(isAuthUserDeletionFenced(result.user!)).toBe(true);
  });
});

describe('withAuthUserDeletionFence', () => {
  it('adds the fence to whatever projection the caller asks for', async () => {
    const findUser = jest.fn(async () => null);
    const fenced = withAuthUserDeletionFence(findUser);

    await fenced({ _id: 'a' });
    await fenced({ _id: 'b' }, '-password');
    await fenced({ _id: 'c' }, ['email', 'role']);

    expect(findUser.mock.calls).toEqual([
      [{ _id: 'a' }, AUTH_USER_DELETION_FENCE_FIELD],
      [{ _id: 'b' }, `-password ${AUTH_USER_DELETION_FENCE_FIELD}`],
      [{ _id: 'c' }, ['email', 'role', AUTH_USER_DELETION_FENCE_FIELD]],
    ]);
  });
});
