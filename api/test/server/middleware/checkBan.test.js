const { Keyv } = require('keyv');
const mockBanLogs = new Keyv();

jest.mock('~/cache', () => ({
  getLogStores: jest.fn(() => mockBanLogs),
}));

jest.mock('@librechat/data-schemas', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock('@librechat/api', () => ({
  isEnabled: (value) => {
    if (typeof value === 'boolean') {
      return value;
    }
    if (typeof value === 'string') {
      return value.toLowerCase().trim() === 'true';
    }
    return false;
  },
  checkRequestBans: jest.requireActual('@librechat/api').checkRequestBans,
  denyEvent: jest.requireActual('@librechat/api').denyEvent,
  getBanIp: jest.requireActual('@librechat/api').getBanIp,
  getBanBody: jest.requireActual('@librechat/api').getBanBody,
  redirectToAuthFailure: (res, { clientDomain, authFailedError }) =>
    res.redirect(`${clientDomain}/login?redirect=false&error=${authFailedError}`),
}));

jest.mock('~/models', () => ({
  findUser: jest.fn(),
}));

jest.mock('~/server/middleware/denyRequest', () => jest.fn().mockResolvedValue(undefined));

jest.mock('ua-parser-js', () => jest.fn(() => ({ browser: { name: 'Chrome' } })));

const checkBan = require('~/server/middleware/checkBan');
const { logger } = require('@librechat/data-schemas');
const { ViolationTypes } = require('librechat-data-provider');
const { findUser } = require('~/models');
const denyRequest = require('~/server/middleware/denyRequest');
const uap = require('ua-parser-js');
const { asTurn } = require('../../helpers/turn');

const createReq = (overrides = {}) => ({
  ip: '192.168.1.1',
  user: { id: 'user123' },
  method: 'GET',
  headers: { 'user-agent': 'Mozilla/5.0' },
  body: {},
  baseUrl: '/api',
  originalUrl: '/api/test',
  ...overrides,
});

const createRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis(),
  redirect: jest.fn().mockReturnThis(),
});

const block = (id = '192.168.1.1') => mockBanLogs.set(id, { expiresAt: Date.now() + 60_000 });

describe('checkBan middleware', () => {
  let originalEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    process.env.BAN_VIOLATIONS = 'true';
    delete process.env.USE_REDIS;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await mockBanLogs.clear();
    process.env = originalEnv;
    jest.clearAllMocks();
  });

  describe('early exits', () => {
    it('calls next() when BAN_VIOLATIONS is disabled', async () => {
      process.env.BAN_VIOLATIONS = 'false';
      await block('user123');
      const next = jest.fn();

      await checkBan(createReq(), createRes(), next);

      expect(next).toHaveBeenCalledWith();
    });

    it('calls next() when BAN_VIOLATIONS is unset', async () => {
      delete process.env.BAN_VIOLATIONS;
      const next = jest.fn();

      await checkBan(createReq(), createRes(), next);

      expect(next).toHaveBeenCalledWith();
    });

    it('calls next() when neither userId nor IP is available', async () => {
      const next = jest.fn();
      const req = createReq({ ip: null, user: null });

      await checkBan(req, createRes(), next);

      expect(next).toHaveBeenCalledWith();
    });
  });

  describe.each([false, true])('current blocks (USE_REDIS=%s)', (useRedis) => {
    beforeEach(() => {
      process.env.USE_REDIS = String(useRedis);
    });

    it('applies a block and its removal to the next signed-in request', async () => {
      const visit = async () => {
        const res = createRes();
        await checkBan(createReq(), res);
        return res.status.mock.lastCall?.[0];
      };
      expect(await visit()).toBeUndefined();
      await block('user123');
      expect(await visit()).toBe(403);
      await mockBanLogs.delete('user123');
      expect(await visit()).toBeUndefined();
    });

    it('checks the owner of a verified trigger and leaves its shared address alone', async () => {
      await block('127.0.0.1');
      const trigger = () => createReq({ ip: '127.0.0.1', ...asTurn({ triggered: true }) });
      const next = jest.fn();
      await checkBan(trigger(), createRes(), next);
      expect(next).toHaveBeenCalledWith();
      await block('user123');
      const res = createRes();
      await checkBan(trigger(), res);
      expect(res.status).toHaveBeenCalledWith(429);
    });

    it('checks the address of an ordinary request with a trigger header', async () => {
      await block();
      const res = createRes();
      await checkBan(createReq({ headers: { 'x-lc-agent-trigger': '1' } }), res);
      expect(res.status).toHaveBeenCalledWith(403);
    });

    it.each([123, { toString: () => '123' }])('matches a non-string user id %p', async (id) => {
      await block('123');
      const res = createRes();
      await checkBan(createReq({ user: { id } }), res);
      expect(res.status).toHaveBeenCalledWith(403);
    });
  });

  describe('active blocks', () => {
    it('redirects instead of sending JSON when the ban hits an OAuth navigation', async () => {
      process.env.DOMAIN_CLIENT = 'http://client.test';
      await block();
      const next = jest.fn();
      const req = createReq({
        isOAuthNavigation: true,
        baseUrl: '/oauth',
        originalUrl: '/oauth/openid/callback',
      });
      const res = createRes();

      await checkBan(req, res, next);

      expect(req.banned).toBe(true);
      expect(res.json).not.toHaveBeenCalled();
      expect(res.redirect).toHaveBeenCalledWith(
        'http://client.test/login?redirect=false&error=auth_banned',
      );
    });

    it.each(['/api/agents/chat/stream/stream-123', '/api/agents/chat/status/conversation-1'])(
      'returns JSON for a banned browser GET without a request body: %s',
      async (originalUrl) => {
        await block();
        const req = createReq({
          body: undefined,
          baseUrl: '/api/agents',
          originalUrl,
        });
        const res = createRes();

        await checkBan(req, res, jest.fn());

        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith({
          message: 'Your account has been temporarily banned due to violations of our service.',
        });
        expect(denyRequest).not.toHaveBeenCalled();
      },
    );

    it('treats a banned queued-turn POST as an early text-saving denial', async () => {
      await block();
      const req = createReq({
        method: 'POST',
        baseUrl: '/api/agents',
        originalUrl: '/api/agents/chat/queued-turns',
        body: { text: 'submitted text' },
      });
      const res = createRes();
      await checkBan(req, res, jest.fn());
      expect(denyRequest).toHaveBeenCalledWith(req, res, { type: ViolationTypes.BAN });
    });

    it('preserves SSE denial for a banned browser interactive chat request', async () => {
      await block();
      const req = createReq({
        method: 'POST',
        baseUrl: '/api/agents',
        originalUrl: '/api/agents/chat/agents',
      });
      const res = createRes();

      await checkBan(req, res, jest.fn());

      expect(denyRequest).toHaveBeenCalledWith(req, res, { type: ViolationTypes.BAN });
      expect(res.status).not.toHaveBeenCalled();
    });

    it.each(['active', 'status', 'stream'])(
      'preserves SSE denial when a custom endpoint uses the POST-only name %s',
      async (endpoint) => {
        await block();
        const req = createReq({
          method: 'POST',
          baseUrl: '/api/agents',
          originalUrl: `/api/agents/chat/${endpoint}`,
        });
        const res = createRes();

        await checkBan(req, res, jest.fn());

        expect(denyRequest).toHaveBeenCalledWith(req, res, { type: ViolationTypes.BAN });
        expect(res.status).not.toHaveBeenCalled();
      },
    );

    it('returns JSON for a bodyless browser POST to an interactive chat path', async () => {
      await block();
      const req = createReq({
        body: undefined,
        method: 'POST',
        baseUrl: '/api/agents',
        originalUrl: '/api/agents/chat/agents',
      });
      const res = createRes();

      await checkBan(req, res, jest.fn());

      expect(res.status).toHaveBeenCalledWith(403);
      expect(denyRequest).not.toHaveBeenCalled();
    });

    it.each(['abort', 'Abort', 'STEER', 'sTeEr'])(
      'returns JSON for a banned browser agent control request: %s',
      async (route) => {
        await block();
        const req = createReq({
          method: 'POST',
          baseUrl: '/api/agents',
          originalUrl: `/api/agents/chat/${route}`,
        });
        const res = createRes();

        await checkBan(req, res, jest.fn());

        expect(res.status).toHaveBeenCalledWith(403);
        expect(denyRequest).not.toHaveBeenCalled();
      },
    );

    it('keeps non-browser agent chat denial as JSON', async () => {
      uap.mockReturnValueOnce({ browser: {} });
      await block();
      const req = createReq({
        method: 'POST',
        baseUrl: '/api/agents',
        originalUrl: '/api/agents/chat/agents',
      });
      const res = createRes();

      await checkBan(req, res, jest.fn());

      expect(res.status).toHaveBeenCalledWith(403);
      expect(denyRequest).not.toHaveBeenCalled();
    });
  });

  it.each(['192.168.1.1', 'user123'])('allows an expired block for %s', async (id) => {
    await mockBanLogs.set(id, { expiresAt: Date.now() - 1 });
    const next = jest.fn();
    await checkBan(createReq(), createRes(), next);
    expect(next).toHaveBeenCalledWith();
  });

  it.each([{}, { expiresAt: null }, { expiresAt: 'invalid' }])(
    'denies a block with an unknown expiration %p',
    async (record) => {
      await mockBanLogs.set('user123', record);
      const res = createRes();
      await checkBan(createReq(), res);
      expect(res.status).toHaveBeenCalledWith(403);
    },
  );

  it('uses only the IP subject when an anonymous request claims an email', async () => {
    await block('test@example.com');
    const req = createReq({ user: null, body: { email: 'test@example.com' } });
    const next = jest.fn();
    await checkBan(req, createRes(), next);
    expect(findUser).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith();
  });

  describe('error handling', () => {
    it('calls next(error) when an unexpected error occurs', async () => {
      jest.spyOn(mockBanLogs, 'getMany').mockRejectedValueOnce(new Error('connection lost'));
      const next = jest.fn();

      await checkBan(createReq(), createRes(), next);

      expect(next).toHaveBeenCalledWith(expect.any(Error));
      expect(logger.error).toHaveBeenCalled();
    });
  });
});
