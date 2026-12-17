const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ViolationTypes } = require('librechat-data-provider');
const { keyvMongo, stopUserGenerations, GenerationJobManager } = require('@librechat/api');
const { deleteAllUserSessions } = require('~/models');
const getLogStores = require('./getLogStores');
const banViolation = require('./banViolation');
const checkBan = require('~/server/middleware/checkBan');

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  stopUserGenerations: jest.fn().mockResolvedValue(undefined),
}));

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
      req._isAgentTrigger = true;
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

  it('stops the authenticated account’s generations after persisting the ban', async () => {
    req.user = { id: errorMessage.user_id, tenantId: 'tenant-1' };
    errorMessage.violation_count = 20;
    const banLogs = getLogStores(ViolationTypes.BAN);
    let recordAtStop;
    stopUserGenerations.mockImplementationOnce(() => {
      recordAtStop = banLogs.get(errorMessage.user_id);
      return Promise.resolve();
    });

    await banViolation(req, res, errorMessage);

    expect(stopUserGenerations).toHaveBeenCalledWith(
      errorMessage.user_id,
      'tenant-1',
      GenerationJobManager,
    );
    await expect(recordAtStop).resolves.toMatchObject({ violation_count: 20 });
  });

  it('keeps the rate-limit response path when ban persistence fails', async () => {
    const banLogs = getLogStores(ViolationTypes.BAN);
    const set = jest.spyOn(banLogs, 'set').mockRejectedValueOnce(new Error('database unavailable'));
    try {
      errorMessage.violation_count = 20;
      await expect(banViolation(req, res, errorMessage)).resolves.toBeUndefined();
      expect(errorMessage.ban).toBeUndefined();
      expect(stopUserGenerations).not.toHaveBeenCalled();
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
