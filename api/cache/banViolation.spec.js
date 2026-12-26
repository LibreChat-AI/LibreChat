const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ViolationTypes } = require('librechat-data-provider');
const { keyvMongo } = require('@librechat/api');
const { deleteAllUserSessions } = require('~/models');
const getLogStores = require('./getLogStores');
const banViolation = require('./banViolation');
const checkBan = require('~/server/middleware/checkBan');
const { setTurn } = require('../test/helpers/turn');

// Mock deleteAllUserSessions since we're testing ban logic, not session deletion
jest.mock('~/models', () => ({
  ...jest.requireActual('~/models'),
  deleteAllUserSessions: jest.fn().mockResolvedValue(true),
}));

describe('banViolation', () => {
  let mongoServer;
  let req, res, errorMessage;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    const mongoUri = mongoServer.getUri();
    await mongoose.connect(mongoUri);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  beforeEach(() => {
    req = {
      ip: '127.0.0.1',
      cookies: {
        refreshToken: 'someToken',
      },
    };
    res = {
      clearCookie: jest.fn(),
    };
    errorMessage = {
      type: 'someViolation',
      user_id: new mongoose.Types.ObjectId().toString(), // Use valid ObjectId
      prev_count: 0,
      violation_count: 0,
    };
    process.env.BAN_VIOLATIONS = 'true';
    process.env.BAN_DURATION = '7200000'; // 2 hours in ms
    process.env.BAN_INTERVAL = '20';
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should not ban if BAN_VIOLATIONS are not enabled', async () => {
    process.env.BAN_VIOLATIONS = 'false';
    await banViolation(req, res, errorMessage);
    expect(errorMessage.ban).toBeFalsy();
  });

  it('should not ban if errorMessage is not provided', async () => {
    await banViolation(req, res, null);
    expect(errorMessage.ban).toBeFalsy();
  });

  it('[1/3] should ban if violation_count crosses the interval threshold: 19 -> 39', async () => {
    errorMessage.prev_count = 19;
    errorMessage.violation_count = 39;
    await banViolation(req, res, errorMessage);
    expect(errorMessage.ban).toBeTruthy();
  });

  it('[2/3] should ban if violation_count crosses the interval threshold: 19 -> 20', async () => {
    errorMessage.prev_count = 19;
    errorMessage.violation_count = 20;
    await banViolation(req, res, errorMessage);
    expect(errorMessage.ban).toBeTruthy();
  });

  const randomValueAbove = Math.floor(20 + Math.random() * 100);
  it(`[3/3] should ban if violation_count crosses the interval threshold: 19 -> ${randomValueAbove}`, async () => {
    errorMessage.prev_count = 19;
    errorMessage.violation_count = randomValueAbove;
    await banViolation(req, res, errorMessage);
    expect(errorMessage.ban).toBeTruthy();
  });

  it.each(['127.0.0.1', '::1', '::ffff:127.0.0.1'])(
    'bans only the user for a verified trigger request from %s',
    async (ip) => {
      const banLogs = getLogStores(ViolationTypes.BAN);
      await banLogs.delete(ip);
      req.ip = ip;
      setTurn(req, { triggered: true });
      errorMessage.violation_count = 20;

      await banViolation(req, res, errorMessage);

      expect(await banLogs.get(errorMessage.user_id)).toEqual(
        expect.objectContaining({ violation_count: 20 }),
      );
      expect(await banLogs.get(ip)).toBeUndefined();
      expect(deleteAllUserSessions).toHaveBeenCalledWith({ userId: errorMessage.user_id });
      expect(res.clearCookie).toHaveBeenCalledWith('refreshToken');
      expect(errorMessage.ban).toBe(true);
      expect(req.ip).toBe(ip);
    },
  );

  it('stores the ban for a violation found after the response was sent', async () => {
    errorMessage.violation_count = 20;
    let settled;
    const app = express();
    app.post('/chat', (_req, outgoing) => {
      outgoing.json({ status: 'started' });
      settled = banViolation(req, outgoing, errorMessage);
      settled.catch(() => undefined);
    });

    expect((await request(app).post('/chat')).body).toEqual({ status: 'started' });
    await expect(settled).resolves.toBeUndefined();

    expect(await getLogStores(ViolationTypes.BAN).get(errorMessage.user_id)).toEqual(
      expect.objectContaining({ violation_count: 20 }),
    );
    expect(deleteAllUserSessions).toHaveBeenCalledWith({ userId: errorMessage.user_id });
    expect(errorMessage.ban).toBe(true);
  });

  it.each([
    ['IPv4', '203.0.113.7:48198', '203.0.113.7:51002', '203.0.113.7'],
    ['bracketed IPv6', '[2001:db8::7]:48198', '[2001:db8::7]:51002', '2001:db8::7'],
  ])(
    'keeps an IP ban for the next connection behind a proxy that adds the port: %s',
    async (_label, first, next, address) => {
      const banLogs = getLogStores(ViolationTypes.BAN);
      const app = express();
      app.set('trust proxy', 1);
      app.post('/violate', async (incoming, outgoing) => {
        errorMessage.violation_count = 20;
        await banViolation(incoming, outgoing, errorMessage);
        outgoing.json({ ok: true });
      });
      app.post('/open', checkBan, (_req, outgoing) => outgoing.json({ ok: true }));
      const send = (path, ip) => request(app).post(path).set('X-Forwarded-For', ip);

      try {
        expect((await send('/open', next)).status).toBe(200);
        expect((await send('/violate', first)).status).toBe(200);
        expect(await banLogs.get(address)).toEqual(
          expect.objectContaining({ user_id: errorMessage.user_id }),
        );
        expect((await send('/open', next)).status).toBe(403);
        expect((await send('/open', '198.51.100.9:48198')).status).toBe(200);
      } finally {
        await banLogs.delete(address);
      }
    },
  );

  it('blocks nobody by a ban that was stored with a port', async () => {
    const banLogs = getLogStores(ViolationTypes.BAN);
    const stored = '203.0.113.8:48198';
    await banLogs.set(stored, { type: 'someViolation', expiresAt: Date.now() + 60_000 }, 60_000);
    const app = express();
    app.set('trust proxy', 1);
    app.post('/open', checkBan, (_req, outgoing) => outgoing.json({ ok: true }));

    const opened = await request(app).post('/open').set('X-Forwarded-For', stored);

    expect(opened.status).toBe(200);
    await banLogs.delete(stored);
  });

  it('keeps the rate-limit response path when ban persistence fails', async () => {
    const banLogs = getLogStores(ViolationTypes.BAN);
    const set = jest.spyOn(banLogs, 'set').mockRejectedValueOnce(new Error('database unavailable'));
    try {
      errorMessage.violation_count = 20;
      await expect(banViolation(req, res, errorMessage)).resolves.toBeUndefined();
      expect(errorMessage.ban).toBeUndefined();
      expect(res.clearCookie).toHaveBeenCalledWith('refreshToken');
    } finally {
      set.mockRestore();
    }
  });

  it('treats an expired Keyv ban as absent even when deleting it fails', async () => {
    const banLogs = getLogStores(ViolationTypes.BAN);
    const get = jest.spyOn(keyvMongo, 'get').mockResolvedValueOnce({
      value: { expiresAt: 1 },
      expires: 1,
    });
    const remove = jest
      .spyOn(keyvMongo, 'delete')
      .mockRejectedValueOnce(new Error('delete failed'));
    try {
      await expect(banLogs.get(errorMessage.user_id)).resolves.toBeUndefined();
      expect(remove).toHaveBeenCalled();
    } finally {
      get.mockRestore();
      remove.mockRestore();
    }
  });

  it('fails closed when the authoritative Mongo ban read rejects', async () => {
    const err = new Error('database unavailable');
    const get = jest.spyOn(keyvMongo, 'get').mockImplementation(async (key) => {
      if (key.includes('ban-cache-v2')) return undefined;
      throw err;
    });
    const next = jest.fn();
    try {
      await checkBan({ ...req, user: { id: errorMessage.user_id } }, res, next);
      expect(next).toHaveBeenCalledWith(err);
    } finally {
      get.mockRestore();
    }
  });

  it('still bans the IP when an ordinary request sends a trigger header', async () => {
    req.headers = { 'x-lc-agent-trigger': '1' };
    errorMessage.violation_count = 20;

    await banViolation(req, res, errorMessage);

    const banLogs = getLogStores(ViolationTypes.BAN);
    expect(await banLogs.get(req.ip)).toEqual(
      expect.objectContaining({ user_id: errorMessage.user_id, violation_count: 20 }),
    );
  });

  it('should handle invalid BAN_INTERVAL and default to 20', async () => {
    process.env.BAN_INTERVAL = 'invalid';
    errorMessage.prev_count = 19;
    errorMessage.violation_count = 39;
    await banViolation(req, res, errorMessage);
    expect(errorMessage.ban).toBeTruthy();
  });

  it('should ban if BAN_DURATION is invalid as default is 2 hours', async () => {
    process.env.BAN_DURATION = 'invalid';
    errorMessage.prev_count = 19;
    errorMessage.violation_count = 39;
    await banViolation(req, res, errorMessage);
    expect(errorMessage.ban).toBeTruthy();
  });

  it('should not ban if BAN_DURATION is 0 but should clear cookies', async () => {
    process.env.BAN_DURATION = '0';
    errorMessage.prev_count = 19;
    errorMessage.violation_count = 39;
    await banViolation(req, res, errorMessage);
    expect(res.clearCookie).toHaveBeenCalledWith('refreshToken');
    expect(res.clearCookie).toHaveBeenCalledWith('openid_sub');
  });

  it('should not ban if violation_count does not change', async () => {
    errorMessage.prev_count = 0;
    errorMessage.violation_count = 0;
    await banViolation(req, res, errorMessage);
    expect(errorMessage.ban).toBeFalsy();
  });

  it('[1/2] should not ban if violation_count does not cross the interval threshold: 0 -> 19', async () => {
    errorMessage.prev_count = 0;
    errorMessage.violation_count = 19;
    await banViolation(req, res, errorMessage);
    expect(errorMessage.ban).toBeFalsy();
  });

  const randomValueUnder = Math.floor(1 + Math.random() * 19);
  it(`[2/2] should not ban if violation_count does not cross the interval threshold: 0 -> ${randomValueUnder}`, async () => {
    errorMessage.prev_count = 0;
    errorMessage.violation_count = randomValueUnder;
    await banViolation(req, res, errorMessage);
    expect(errorMessage.ban).toBeFalsy();
  });

  it('[EDGE CASE] should not ban if violation_count is lower', async () => {
    errorMessage.prev_count = 0;
    errorMessage.violation_count = -10;
    await banViolation(req, res, errorMessage);
    expect(errorMessage.ban).toBeFalsy();
  });
});
