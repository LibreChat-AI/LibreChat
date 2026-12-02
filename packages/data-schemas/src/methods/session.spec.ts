import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { SessionMethods } from './session';
import { createSessionMethods, createSessionToken, REFRESH_TOKEN_ROTATED } from './session';
import { resetTenantStrictCache } from '~/tenant/policy';
import { tenantStorage } from '~/config/tenantContext';
import { createSessionModel } from '~/models/session';
import { hashToken } from '~/crypto';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let server: MongoMemoryServer;
let methods: SessionMethods;

const userId = new mongoose.Types.ObjectId().toString();

beforeAll(async () => {
  process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET ?? 'refresh-secret';
  server = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  await mongoose.connect(server.getUri());
  createSessionModel(mongoose);
  methods = createSessionMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
  resetTenantStrictCache();
});

beforeEach(async () => {
  await mongoose.models.Session.deleteMany({});
});

describe('Mongo plain sessions', () => {
  it('creates once and always returns string identifiers without document methods', async () => {
    const { session, refreshToken } = await methods.createSession(userId);
    expect(session).toMatchObject({
      _id: expect.stringMatching(/^[a-f\d]{24}$/),
      user: userId,
      refreshTokenHash: await hashToken(refreshToken),
      expiration: expect.any(Date),
    });
    expect(session).not.toHaveProperty('save');
    const found = await methods.findSession({ refreshToken }, { lean: false });
    expect(found).toEqual(session);
    expect(found).not.toHaveProperty('save');
    expect(await mongoose.models.Session.countDocuments()).toBe(1);
  });

  it('upserts external sessions as plain records', async () => {
    const expiration = new Date(Date.now() + 60_000);
    const session = await methods.upsertSession(userId, 'external', {
      expiration,
      authMethod: 'openid',
    });
    expect(session).toMatchObject({ user: userId, authMethod: 'openid' });
    expect(session).not.toHaveProperty('save');
    expect(await methods.upsertSession(userId, 'external', { expiration })).toEqual(session);
  });

  it('atomically rotates only the observed hash and rejects the losing rotation', async () => {
    const { session } = await methods.createSession(userId);
    const observed = { ...session };
    const results = await Promise.allSettled([
      methods.generateRefreshToken(session),
      methods.generateRefreshToken(session),
    ]);
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'fulfilled' }),
        expect.objectContaining({
          status: 'rejected',
          reason: expect.objectContaining({ code: REFRESH_TOKEN_ROTATED }),
        }),
      ]),
    );
    expect(session).toEqual(observed);
    expect(await methods.findSession({ sessionId: session._id })).not.toMatchObject({
      refreshTokenHash: session.refreshTokenHash,
    });
  });

  it('never resurrects a session deleted between lookup and rotation', async () => {
    const { session } = await methods.createSession(userId);
    await methods.deleteSession({ sessionId: session._id });
    await expect(methods.generateRefreshToken(session)).rejects.toMatchObject({
      code: REFRESH_TOKEN_ROTATED,
    });
    expect(await mongoose.models.Session.countDocuments()).toBe(0);
  });

  it('does not rotate when the stored expiration differs from the one observed', async () => {
    const { session, refreshToken } = await methods.createSession(userId);
    const stored = await methods.upsertSession(userId, refreshToken, {
      expiration: new Date(session.expiration.getTime() + 60_000),
    });
    await expect(methods.generateRefreshToken(session)).rejects.toMatchObject({
      code: REFRESH_TOKEN_ROTATED,
    });
    expect(await methods.findSession({ refreshToken })).toEqual(stored);
  });

  it('rejects no-op hash transitions rather than allowing repeated claims', async () => {
    const session = await methods.upsertSession(userId, 'unchanged', {
      expiration: new Date(Date.now() + 60_000),
    });
    const rotating = createSessionMethods(mongoose, { signPayload: async () => 'unchanged' });
    await expect(rotating.generateRefreshToken(session)).rejects.toMatchObject({
      code: 'GENERATE_TOKEN_FAILED',
    });
    expect(await methods.findSession({ refreshToken: 'unchanged' })).toEqual(session);
  });

  it('does not rotate or revoke another tenant session', async () => {
    const session = await tenantStorage.run(
      { tenantId: 'a' },
      async () => (await methods.createSession(userId)).session,
    );
    await tenantStorage.run({ tenantId: 'b' }, async () => {
      expect(await methods.findSession({ sessionId: session._id })).toBeNull();
      await expect(methods.generateRefreshToken(session)).rejects.toMatchObject({
        code: REFRESH_TOKEN_ROTATED,
      });
      expect((await methods.deleteAllUserSessions(userId)).deletedCount).toBe(0);
    });
    await tenantStorage.run({ tenantId: 'a' }, async () => {
      await expect(
        methods.generateRefreshToken({ ...session, tenantId: 'b' }),
      ).rejects.toMatchObject({ code: REFRESH_TOKEN_ROTATED });
      expect(await methods.findSession({ sessionId: session._id })).toEqual(session);
    });
  });
});

/** Reads the session the way the refresh handler does, then rotates it. */
async function rotate(refreshToken: string): Promise<string> {
  const session = await methods.findSession({ userId, refreshToken }, { lean: false });
  return methods.generateRefreshToken(session!);
}

describe('session rotation', () => {
  it('signs distinct tokens for the same session in the same millisecond', async () => {
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const session = { _id: userId, user: userId, expiration: new Date(now + 60_000) };
    const [first, second] = await Promise.all([
      createSessionToken(session),
      createSessionToken(session),
    ]);
    expect(first.refreshToken).not.toBe(second.refreshToken);
    expect(first.refreshTokenHash).not.toBe(second.refreshTokenHash);
  });

  it('matches a replaced token only for callers that ask for the grace window', async () => {
    const { session, refreshToken: initial } = await methods.createSession(userId, {
      authMethod: 'local',
    });
    const current = await rotate(initial);

    expect(await methods.findSession({ userId, refreshToken: initial })).toBeNull();
    expect(
      await methods.findSession({ userId, refreshToken: initial }, { graceMs: 60_000 }),
    ).toMatchObject({
      user: userId,
      authMethod: 'local',
      previousRefreshTokens: [{ hash: session.refreshTokenHash, rotatedAt: expect.any(Date) }],
    });
    expect(
      await methods.findSession({ userId, refreshToken: current }, { graceMs: 60_000 }),
    ).not.toBeNull();
  });

  it('matches every token replaced inside the window, and none once it has passed', async () => {
    const { refreshToken: initial } = await methods.createSession(userId);
    const second = await rotate(initial);
    const third = await rotate(second);
    const find = (refreshToken: string) =>
      methods.findSession({ userId, refreshToken }, { graceMs: 60_000 });

    for (const token of [initial, second, third]) {
      expect(await find(token)).not.toBeNull();
    }

    await mongoose.models.Session.updateOne(
      { user: userId },
      { $set: { 'previousRefreshTokens.$[].rotatedAt': new Date(Date.now() - 61_000) } },
    );
    expect(await find(initial)).toBeNull();
    expect(await find(second)).toBeNull();
    expect(await find(third)).not.toBeNull();
  });

  it('keeps only the latest replaced tokens', async () => {
    const { refreshToken: initial } = await methods.createSession(userId);
    const tokens = [initial];
    for (let round = 0; round < 11; round++) {
      tokens.push(await rotate(tokens[tokens.length - 1]));
    }
    const find = (refreshToken: string) =>
      methods.findSession({ userId, refreshToken }, { graceMs: 60_000 });

    expect(new Set(tokens).size).toBe(tokens.length);
    expect(await find(tokens[0])).toBeNull();
    expect((await find(tokens[1]))?.previousRefreshTokens).toHaveLength(10);
  });

  it('lets only the first of two rotations from the same read replace the token', async () => {
    const { refreshToken: initial } = await methods.createSession(userId);
    const [a, b] = await Promise.all([
      methods.findSession({ userId, refreshToken: initial }, { lean: false }),
      methods.findSession({ userId, refreshToken: initial }, { lean: false }),
    ]);

    const winner = await methods.generateRefreshToken(a!);
    await expect(methods.generateRefreshToken(b!)).rejects.toMatchObject({
      code: REFRESH_TOKEN_ROTATED,
    });

    expect(await methods.findSession({ userId, refreshToken: winner })).not.toBeNull();
    expect(await mongoose.models.Session.countDocuments({ user: userId })).toBe(1);
  });
});
