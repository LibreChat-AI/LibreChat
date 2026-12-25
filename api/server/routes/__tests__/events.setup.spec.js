/**
 * Who may set agent events up, through the real routes, the real grant check and a real
 * database. Only the app's own singletons are stood in for: sign-in (which here names the
 * caller from a header), the trigger queue, and the base config.
 */
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { PrincipalType, SystemRoles } = require('librechat-data-provider');

const TENANT = 'tenant-a';
const STRANGER = 'tenant-b';
const id = () => new mongoose.Types.ObjectId().toString();
/** A role holds the grants: a user is given the role. */
const USERS = {
  plain: { id: id(), role: 'USER', tenantId: TENANT },
  reader: { id: id(), role: 'EVENT_READER', tenantId: TENANT },
  manager: { id: id(), role: 'EVENT_MANAGER', tenantId: TENANT },
  stranger: { id: id(), role: 'EVENT_MANAGER', tenantId: STRANGER },
  admin: { id: id(), role: SystemRoles.ADMIN },
};

jest.mock('~/models', () => {
  const { createModels, createMethods } = require('@librechat/data-schemas');
  const mongoose = require('mongoose');
  createModels(mongoose);
  return createMethods(mongoose);
});
jest.mock('~/server/middleware', () => {
  const { tenantContextMiddleware } = require('@librechat/api');
  return {
    requireJwtAuth: (req, res, next) => {
      const user = mockUsers()[req.headers['x-test-user']];
      if (user == null) {
        return res.status(401).json({ message: 'Unauthorized' });
      }
      req.user = { ...user };
      return tenantContextMiddleware(req, res, next);
    },
  };
});
jest.mock('~/server/services/Agents/triggers', () => ({
  agentTriggerDeadLetters: {
    list: jest.fn(async () => ({ letters: [], total: 0 })),
    get: jest.fn(async () => null),
    requeue: jest.fn(),
    dismiss: jest.fn(),
  },
}));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn(async () => ({})) }));
jest.mock('~/server/services/Schedules/access', () => ({ resolveAgentFireAccess: jest.fn() }));
jest.mock('~/server/services/Events/subject', () => ({ service: {}, bounds: () => ({}) }));
// Every connection is shared with the caller here; its own spec covers the wiring.
jest.mock('~/server/services/Events/sharing', () => ({
  adopt: jest.fn(async () => undefined),
  welcome: jest.fn(async () => undefined),
  forget: jest.fn(async () => undefined),
  usable: jest.fn(async () => true),
  describe: jest.fn(async (connections) =>
    connections.map((c) => ({ resourceId: c.resourceId ?? 'r', permissions: 15 })),
  ),
}));

function mockUsers() {
  return USERS;
}

const SETUP = '/api/agents/events/setup';
const LETTER = '507f1f77bcf86cd799439011';
const ADMIN = '/api/admin/events';

let server;
let db;
let app;
let connection;

const as = (user, method, path) => request(app)[method](path).set('x-test-user', user);

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  db = require('~/models');
  await db.seedSystemGrants();
  const grant = (principalId, capability, tenantId) =>
    db.grantCapability({ principalType: PrincipalType.ROLE, principalId, capability, tenantId });
  await grant('EVENT_READER', 'read:events', TENANT);
  await grant('EVENT_MANAGER', 'manage:events', TENANT);
  await grant('EVENT_MANAGER', 'manage:events', STRANGER);

  const { tenantStorage, createConnections } = require('@librechat/data-schemas');
  const bound = await tenantStorage.run({ tenantId: TENANT }, () =>
    createConnections(mongoose).bind({
      provider: 'github',
      installation: '4400',
      account: { id: 'acct-4400', name: 'example-org' },
      createdBy: USERS.manager.id,
    }),
  );
  connection = bound.value;

  app = express();
  app.use(express.json());
  app.use(SETUP.replace('/setup', ''), require('../events'));
  app.use(ADMIN, require('../admin/events'));
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

/** Every setup mount, with the grant it asks for. */
const mounts = () => [
  ['get', `${SETUP}/connections`, 'read'],
  ['get', `${SETUP}/connections/${connection.id}/usage`, 'read'],
  ['post', `${SETUP}/connections/install`, 'manage'],
  ['post', `${SETUP}/connections`, 'manage'],
  ['patch', `${SETUP}/connections/${connection.id}`, 'manage'],
  ['delete', `${SETUP}/connections/conn_00000000-0000-4000-8000-000000000000`, 'manage'],
  ['get', `${SETUP}/dead`, 'read'],
  ['post', `${SETUP}/dead/${LETTER}/requeue`, 'manage'],
  ['delete', `${SETUP}/dead/${LETTER}`, 'manage'],
  ['get', `${SETUP}/sources`, 'read'],
  ['post', `${SETUP}/sources`, 'manage'],
  ['post', `${SETUP}/sources/conn_00000000-0000-4000-8000-000000000000/rotate`, 'manage'],
  ['post', `${SETUP}/sources/conn_00000000-0000-4000-8000-000000000000/retire`, 'manage'],
  ['delete', `${SETUP}/sources/conn_00000000-0000-4000-8000-000000000000`, 'manage'],
];

describe('agent event setup routes', () => {
  it('turns away a request nobody signed, on every mount', async () => {
    for (const [method, path] of [['get', `${SETUP}/access`], ...mounts()]) {
      const res = await request(app)[method](path).send({});
      expect([method, path, res.status]).toEqual([method, path, 401]);
    }
  });

  it('refuses every mount to a role with no event grant, and tells it so', async () => {
    for (const [method, path] of mounts()) {
      const res = await as('plain', method, path).send({});
      expect([method, path, res.status]).toEqual([method, path, 403]);
    }
    const access = await as('plain', 'get', `${SETUP}/access`);
    expect(access.status).toBe(200);
    expect(access.body).toEqual({ read: false, manage: false, use: false });
  });

  it('lets a role with the read grant list and count, and nothing else', async () => {
    for (const [method, path, grant] of mounts()) {
      const res = await as('reader', method, path).send({});
      const expected = grant === 'read' ? 200 : 403;
      expect([method, path, res.status]).toEqual([method, path, expected]);
    }
    const access = await as('reader', 'get', `${SETUP}/access`);
    expect(access.body).toEqual({ read: true, manage: false, use: false });
  });

  it('lets a role with the manage grant reach every handler, which then checks the request', async () => {
    const access = await as('manager', 'get', `${SETUP}/access`);
    expect(access.body).toEqual({ read: true, manage: true, use: false });

    const list = await as('manager', 'get', `${SETUP}/connections`);
    expect(list.status).toBe(200);
    expect(list.body.connections.map((entry) => entry.id)).toEqual([connection.id]);
    expect(list.body.configured).toBe(false);

    const usage = await as('manager', 'get', `${SETUP}/connections/${connection.id}/usage`);
    expect(usage.body).toEqual({ subscriptions: 0, watches: 0 });

    // The base config here has no events section, so starting an install is refused by the
    // handler itself, not by the gate.
    const install = await as('manager', 'post', `${SETUP}/connections/install`);
    expect([install.status, install.body.code]).toEqual([409, 'CONNECTION_NOT_CONFIGURED']);

    const bind = await as('manager', 'post', `${SETUP}/connections`).send({});
    expect([bind.status, bind.body.code]).toEqual([400, 'CONNECTION_INVALID']);

    const missing = await as(
      'manager',
      'delete',
      `${SETUP}/connections/conn_00000000-0000-4000-8000-000000000000`,
    );
    expect([missing.status, missing.body.code]).toEqual([404, 'CONNECTION_NOT_FOUND']);

    // Webhook sources, with events off in this base config: listed as none, and not added.
    const sources = await as('manager', 'get', `${SETUP}/sources`);
    expect(sources.body).toEqual({ sources: [], configured: false });
    const added = await as('manager', 'post', `${SETUP}/sources`).send({ name: 'Billing' });
    expect([added.status, added.body.code]).toEqual([409, 'CONNECTION_NOT_CONFIGURED']);
    const gone = await as(
      'manager',
      'delete',
      `${SETUP}/sources/conn_00000000-0000-4000-8000-000000000000`,
    );
    expect([gone.status, gone.body.code]).toEqual([404, 'CONNECTION_NOT_FOUND']);
  });

  it("reads and acts on the dead letters of the caller's own tenant only", async () => {
    const { agentTriggerDeadLetters: letters } = require('~/server/services/Agents/triggers');
    letters.list.mockClear();
    letters.get.mockClear();

    const list = await as('manager', 'get', `${SETUP}/dead?limit=5`);
    expect(list.status).toBe(200);
    expect(list.body).toEqual({ letters: [], total: 0, limit: 5, offset: 0 });
    expect(letters.list).toHaveBeenCalledWith(TENANT, { limit: 5, offset: 0 });

    // No such letter in this tenant: the handler is reached and says so.
    const requeue = await as('manager', 'post', `${SETUP}/dead/${LETTER}/requeue`);
    expect([requeue.status, requeue.body.code]).toEqual([404, 'DEAD_LETTER_NOT_FOUND']);
    expect(letters.get).toHaveBeenCalledWith(TENANT, LETTER);
    expect(letters.requeue).not.toHaveBeenCalled();

    await as('stranger', 'delete', `${SETUP}/dead/${LETTER}`);
    expect(letters.get).toHaveBeenLastCalledWith(STRANGER, LETTER);
    expect(letters.dismiss).not.toHaveBeenCalled();
  });

  it('needs neither admin access nor the agent events role permission', async () => {
    // The same role is turned away by the admin mount, which asks for admin access first.
    const admin = await as('manager', 'get', `${ADMIN}/connections`);
    expect(admin.status).toBe(403);

    const mine = await as('manager', 'get', `${SETUP}/connections`);
    expect(mine.status).toBe(200);

    // No role named EVENT_MANAGER exists, so it holds no `AGENT_EVENTS` permission either: the
    // owner routes beside these refuse it.
    const owner = await as('manager', 'get', '/api/agents/events/subscriptions');
    expect(owner.status).toBe(403);
  });

  it('keeps the admin mount as it was for an admin', async () => {
    const admin = await as('admin', 'get', `${ADMIN}/connections`);
    expect(admin.status).toBe(200);

    const dead = await as('admin', 'get', `${ADMIN}/dead`);
    expect(dead.status).toBe(200);
  });

  it("shows and changes nothing of another tenant's, whatever grant the caller holds there", async () => {
    const access = await as('stranger', 'get', `${SETUP}/access`);
    expect(access.body).toEqual({ read: true, manage: true, use: false });

    const list = await as('stranger', 'get', `${SETUP}/connections`);
    expect(list.body.connections).toEqual([]);

    const usage = await as('stranger', 'get', `${SETUP}/connections/${connection.id}/usage`);
    expect(usage.status).toBe(404);

    const mark = await as('stranger', 'patch', `${SETUP}/connections/${connection.id}`).send({
      status: 'suspended',
    });
    expect(mark.status).toBe(404);

    const remove = await as('stranger', 'delete', `${SETUP}/connections/${connection.id}`);
    expect(remove.status).toBe(404);

    const still = await as('manager', 'get', `${SETUP}/connections`);
    expect(still.body.connections.map((entry) => [entry.id, entry.status])).toEqual([
      [connection.id, 'active'],
    ]);
  });

  it('writes an audit entry for a change made through the setup mount', async () => {
    const before = await mongoose.models.AuditLog.countDocuments({});

    const mark = await as('manager', 'patch', `${SETUP}/connections/${connection.id}`).send({
      status: 'suspended',
    });
    expect([mark.status, mark.body.status]).toEqual([200, 'suspended']);

    const entries = await mongoose.models.AuditLog.find({
      action: 'event_connection.suspended',
    }).lean();
    expect(entries.length).toBeGreaterThan(0);
    expect(await mongoose.models.AuditLog.countDocuments({})).toBeGreaterThan(before);

    await as('manager', 'patch', `${SETUP}/connections/${connection.id}`).send({
      status: 'active',
    });
  });
});
