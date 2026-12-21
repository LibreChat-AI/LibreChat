const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { Permissions, PermissionTypes } = require('librechat-data-provider');

/**
 * The role gate, the role lookup and the consent host are real: roles are seeded into in-memory
 * MongoDB and the router's own `consent.handlers` answer allowed requests. Stubbed are the
 * external integrations the consent host only reaches when enrolling tools (MCP registry, provider
 * model listing, app config loading), the schedule fire service, and sign-in, which is a
 * `req.user` fixture because JWT verification is not the subject here.
 */
let mockUser;
const mockOboHandlers = {
  describeFromRequest: jest.fn((_req, res) => res.json({ targets: [] })),
  enrollFromRequest: jest.fn((_req, res) => res.status(204).end()),
  revokeFromRequest: jest.fn((_req, res) => res.status(204).end()),
  purgeSchedule: jest.fn(),
};
jest.mock('~/server/services/Schedules/obo', () => mockOboHandlers);
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = mockUser;
    next();
  },
  configMiddleware: (_req, _res, next) => next(),
  messageIpLimiter: (_req, _res, next) => next(),
}));
jest.mock('~/config', () => ({ getMCPServersRegistry: jest.fn() }));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/server/controllers/ModelController', () => ({ getModelsConfig: jest.fn() }));
jest.mock('~/server/services/Schedules', () => ({}));
jest.mock('~/server/services/Schedules/mcp', () => ({}));

const { createModels } = require('@librechat/data-schemas');
const schedulesRouter = require('../schedules');

const app = express();
app.use(express.json());
app.use('/api/schedules', schedulesRouter);

let mongoServer;
let roleCount = 0;

/** Signs in a user whose role holds exactly `permissions` for SCHEDULES. */
async function signInWith(permissions) {
  const role = `SCHEDULE_ROLE_${++roleCount}`;
  await mongoose.models.Role.create({
    name: role,
    permissions: { [PermissionTypes.SCHEDULES]: permissions },
  });
  const id = new mongoose.Types.ObjectId();
  mockUser = { id: id.toString(), _id: id, role };
}

beforeAll(async () => {
  delete process.env.DEFAULT_TENANT_ID;
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

describe('schedule MCP consent routes enforce the SCHEDULES role gate', () => {
  it.each([
    ['get', {}],
    ['get', { [Permissions.CREATE]: true }],
    ['delete', {}],
    ['delete', { [Permissions.USE]: true }],
  ])('%s /:id/mcp-consent returns 403 for a role holding %j', async (method, permissions) => {
    await signInWith(permissions);

    const res = await request(app)[method]('/api/schedules/schedule-1/mcp-consent');

    expect(res.status).toBe(403);
    expect(res.body.code).toBeUndefined();
  });

  /** The consent host's own answer for a schedule the user does not own proves it ran. */
  it.each([
    ['get', { [Permissions.USE]: true }],
    ['delete', { [Permissions.USE]: true, [Permissions.CREATE]: true }],
  ])(
    '%s /:id/mcp-consent reaches the consent handler for a role holding %j',
    async (method, permissions) => {
      await signInWith(permissions);

      const res = await request(app)[method]('/api/schedules/schedule-1/mcp-consent');

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ code: 'consent_not_found' });
    },
  );

  it.each([
    ['get', {}, 403],
    ['get', { [Permissions.USE]: true }, 200],
  ])('%s /:id/obo with a role holding %j returns %i', async (method, permissions, status) => {
    await signInWith(permissions);
    const res = await request(app)[method]('/api/schedules/schedule-1/obo');
    expect(res.status).toBe(status);
  });

  it.each([
    ['post', {}, 403],
    ['post', { [Permissions.USE]: true }, 403],
    ['post', { [Permissions.USE]: true, [Permissions.CREATE]: true }, 204],
    ['delete', {}, 403],
    ['delete', { [Permissions.USE]: true }, 403],
    ['delete', { [Permissions.USE]: true, [Permissions.CREATE]: true }, 204],
  ])(
    '%s /:id/obo/:server with a role holding %j returns %i',
    async (method, permissions, status) => {
      await signInWith(permissions);
      const res = await request(app)[method]('/api/schedules/schedule-1/obo/Graph');
      expect(res.status).toBe(status);
    },
  );
});
