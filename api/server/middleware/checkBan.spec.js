const mongoose = require('mongoose');
const { createModels } = require('@librechat/data-schemas');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ErrorTypes, ViolationTypes } = require('librechat-data-provider');
const { asTurn } = require('../../test/helpers/turn');

/** Violation logs are file-backed in production; keep the real namespaced Keyv, swap only the store. */
jest.mock('~/cache/getLogStores', () => {
  const { Keyv } = jest.requireActual('keyv');
  const { ViolationTypes } = jest.requireActual('librechat-data-provider');
  const getLogStores = jest.requireActual('~/cache/getLogStores');
  const violationLogs = new Map();
  return (type) => {
    if (type === ViolationTypes.BAN) {
      return getLogStores(type);
    }
    if (!violationLogs.has(type)) {
      const namespace = type === ViolationTypes.GENERAL ? 'violations' : `violations:${type}`;
      violationLogs.set(type, new Keyv({ store: new Map(), namespace }));
    }
    return violationLogs.get(type);
  };
});

jest.mock('~/models', () => ({
  ...jest.requireActual('~/models'),
  deleteAllUserSessions: jest.fn().mockResolvedValue(true),
}));

process.env.BAN_VIOLATIONS = 'true';
process.env.BAN_INTERVAL = '20';
delete process.env.USE_REDIS;

const logViolation = require('~/cache/logViolation');
const checkBan = require('./checkBan');

/** Passport's social strategies hand the callback a lean user: an ObjectId `_id` and no `id`. */
const createOAuthCallbackReq = (userId, ip) => ({
  ip,
  user: { _id: userId },
  method: 'GET',
  headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0.0.0' },
  body: {},
  baseUrl: '/oauth',
  originalUrl: '/oauth/google/callback',
  isOAuthNavigation: true,
});

const createRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis(),
  redirect: jest.fn().mockReturnThis(),
  clearCookie: jest.fn(),
});

describe('checkBan with namespaced Keyv stores and ObjectId user ids', () => {
  let mongoServer;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    createModels(mongoose);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  it('lets an unbanned OAuth user through without Redis', async () => {
    const next = jest.fn();
    const req = createOAuthCallbackReq(new mongoose.Types.ObjectId(), '10.0.0.1');

    await checkBan(req, createRes(), next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith();
    expect(req.banned).toBeUndefined();
  });

  it("stops a banned user's triggers, and nobody else's, on the shared loopback address", async () => {
    const ip = '::1';
    const user = { id: new mongoose.Types.ObjectId().toString() };
    const errorMessage = { type: ViolationTypes.CONCURRENT };

    await logViolation(
      { ip, user, headers: {} },
      createRes(),
      ViolationTypes.CONCURRENT,
      errorMessage,
      20,
    );
    expect(errorMessage.ban).toBe(true);

    const otherUserReq = {
      ip,
      user: { id: new mongoose.Types.ObjectId().toString() },
      headers: {},
      ...asTurn({ triggered: true }),
    };
    const next = jest.fn();
    await checkBan(otherUserReq, createRes(), next);

    expect(next).toHaveBeenCalledWith();
    expect(otherUserReq.banned).toBeUndefined();

    const bannedUserReq = { ...otherUserReq, user };
    const bannedUserRes = createRes();
    const bannedUserNext = jest.fn();
    await checkBan(bannedUserReq, bannedUserRes, bannedUserNext);

    expect(bannedUserNext).not.toHaveBeenCalled();
    // A ban ends by itself, so the event is tried again and not refused for good.
    expect(bannedUserRes.status).toHaveBeenCalledWith(429);
    expect(bannedUserReq.banned).toBe(true);
  });

  it('does not turn an anonymous IP ban into a user ban', async () => {
    const user = await mongoose.models.User.create({
      email: 'ban-cache-target@example.test',
      name: 'Cache target',
      username: 'ban_cache_target',
    });
    const ip = '10.0.0.10';
    const banLogs = require('~/cache').getLogStores(ViolationTypes.BAN);
    await banLogs.set(ip, { expiresAt: Date.now() + 60_000 });
    const req = createOAuthCallbackReq(user._id, ip);
    delete req.user;
    req.body = { email: user.email };
    const denied = jest.fn();
    await checkBan(req, createRes(), denied);
    expect(denied).not.toHaveBeenCalled();
    expect(req.banned).toBe(true);

    const next = jest.fn();
    await checkBan(createOAuthCallbackReq(user._id, '10.0.0.11'), createRes(), next);
    expect(next).toHaveBeenCalledWith();
  });

  it('does not disclose account ban status from an unauthenticated email', async () => {
    const user = await mongoose.models.User.create({
      email: 'banned-account@example.test',
      name: 'Banned user',
      username: 'banned_account',
    });
    const banLogs = require('~/cache').getLogStores(ViolationTypes.BAN);
    await banLogs.set(user._id.toString(), { expiresAt: Date.now() + 60_000 });
    const req = createOAuthCallbackReq(user._id, '10.0.0.12');
    delete req.user;
    req.body = { email: user.email };
    const next = jest.fn();
    await checkBan(req, createRes(), next);
    expect(next).toHaveBeenCalledWith();
    expect(req.banned).toBeUndefined();
  });

  it('enforces a ban recorded for the same user from another address', async () => {
    const userId = new mongoose.Types.ObjectId();
    const violationReq = createOAuthCallbackReq(userId, '10.0.0.2');
    const errorMessage = { type: ViolationTypes.LOGINS };

    await logViolation(violationReq, createRes(), ViolationTypes.LOGINS, errorMessage, 20);
    expect(errorMessage.ban).toBe(true);

    const next = jest.fn();
    const res = createRes();
    const req = createOAuthCallbackReq(new mongoose.Types.ObjectId(userId.toString()), '10.0.0.3');

    await checkBan(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(req.banned).toBe(true);
    expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining(ErrorTypes.AUTH_BANNED));
  });
});
