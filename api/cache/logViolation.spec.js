const { Keyv } = require('keyv');
const jwt = require('jsonwebtoken');
const express = require('express');
const request = require('supertest');
const { ViolationTypes } = require('librechat-data-provider');
const {
  captureTurnOrigin,
  isAgentTriggerRequest,
  generateAgentTriggerToken,
} = require('@librechat/api');

const mockStores = new Map();

jest.mock('./getLogStores', () => (type) => mockStores.get(type));
jest.mock('~/models', () => ({ deleteAllUserSessions: jest.fn().mockResolvedValue(true) }));

const { deleteAllUserSessions } = require('~/models');
const logViolation = require('./logViolation');

const OWNER = 'owner-1';
const type = ViolationTypes.CONCURRENT;

/** An event the trigger host delivers, which a person can copy into a body of their own. */
const agentTrigger = {
  version: 1,
  event: {
    id: 'event-1',
    type: 'webhook.received',
    occurredAt: 1,
    source: { type: 'subscription', id: 'sub_1' },
  },
};

describe('logViolation', () => {
  const env = process.env;
  let app;

  beforeEach(() => {
    process.env = { ...env, JWT_SECRET: 'test-secret', BAN_VIOLATIONS: 'true' };
    mockStores.clear();
    for (const name of [ViolationTypes.GENERAL, ViolationTypes.BAN, type]) {
      mockStores.set(name, new Keyv({ ttl: 60_000 }));
    }

    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: OWNER };
      captureTurnOrigin(req, isAgentTriggerRequest(req));
      next();
    });
    app.post('/refused', async (req, res) => {
      await logViolation(req, res, type, { type }, 1);
      res.status(429).json({ type });
    });
  });

  afterEach(() => {
    process.env = env;
  });

  /** As many refusals as it takes to be banned with the default interval. */
  async function refuse(token, headers = {}) {
    for (let i = 0; i < 20; i++) {
      await request(app)
        .post('/refused')
        .set({ Authorization: `Bearer ${token}`, ...headers })
        .send({ agentTrigger })
        .expect(429);
    }
  }

  it('never counts a refused automation run against its owner', async () => {
    await refuse(generateAgentTriggerToken(OWNER), { 'x-lc-agent-trigger': '1' });

    expect(await mockStores.get(type).get(OWNER)).toBeUndefined();
    expect(await mockStores.get(ViolationTypes.GENERAL).get(OWNER)).toBeUndefined();
    expect(await mockStores.get(ViolationTypes.BAN).get(OWNER)).toBeUndefined();
    expect(deleteAllUserSessions).not.toHaveBeenCalled();
  });

  it.each([
    ['who sends an ordinary request', {}],
    ['who copies the headers and body of the trigger host', { 'x-lc-agent-trigger': '1' }],
  ])('still counts and bans a person %s', async (_label, headers) => {
    await refuse(jwt.sign({ id: OWNER }, 'test-secret'), headers);

    expect(await mockStores.get(type).get(OWNER)).toBe(20);
    expect(await mockStores.get(ViolationTypes.BAN).get(OWNER)).toMatchObject({ type });
    expect(deleteAllUserSessions).toHaveBeenCalledWith({ userId: OWNER });
  });
});
