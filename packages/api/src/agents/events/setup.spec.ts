import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  Permissions,
  PermissionBits,
  ResourceType,
  AccessRoleIds,
  PrincipalType,
  PermissionTypes,
} from 'librechat-data-provider';
import {
  logger,
  tenantStorage,
  createWatches,
  createConnections,
  SystemCapabilities,
  createSubscriptions,
} from '@librechat/data-schemas';
import type { Subscriptions, Connections, Watches, IUser } from '@librechat/data-schemas';
import type { NextFunction, Request, Response } from 'express';
import type { Connection } from 'librechat-data-provider';
import type { ConnectionSharing, ConnectionSharingDeps } from './sharing';
import type { SetupDeps } from './setup';
import { createConnectionSharing } from './sharing';
import { createSetupHandlers } from './setup';

const DB_SETUP_TIMEOUT_MS = 60_000;
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const OWNER = new mongoose.Types.ObjectId().toString();
const OTHER = new mongoose.Types.ObjectId().toString();
const TENANT = 'tenant-a';
const STRANGER = 'tenant-b';

let server: MongoMemoryServer;
let connections: Connections;
let subscriptions: Subscriptions;
let watches: Watches;
let held: Set<string>;
let has: jest.MockedFunction<SetupDeps['has']>;
/** An ACL held in memory, over the real adoption marks of the connection store. */
let entries: Array<{ type: PrincipalType; id: string | null; resource: string; bits: number }>;
let sharing: ConnectionSharing;

function share(): ConnectionSharing {
  const roles: Record<string, { _id: string; permBits: number }> = {
    [AccessRoleIds.EVENT_CONNECTION_OWNER]: { _id: 'owner-role', permBits: 15 },
    [AccessRoleIds.EVENT_CONNECTION_VIEWER]: { _id: 'viewer-role', permBits: 1 },
  };
  const deps: ConnectionSharingDeps = {
    findRoleByIdentifier: async (id: string) =>
      roles[id] ? { ...roles[id], resourceType: ResourceType.EVENT_CONNECTION } : null,
    grantPermission: async (type, id, _resourceType, resource, bits) => {
      const entry = { type, id, resource: String(resource), bits };
      const at = entries.findIndex(
        (e) => e.type === type && e.id === id && e.resource === entry.resource,
      );
      if (at >= 0) entries[at] = entry;
      else entries.push(entry);
      return entry;
    },
    checkPermission: async ({ userId, resourceId, requiredPermission }) =>
      entries.some(
        (e) =>
          e.resource === String(resourceId) &&
          (e.type === PrincipalType.PUBLIC || e.id === userId) &&
          (e.bits & requiredPermission) === requiredPermission,
      ),
    // The connection bypass is `manage:events`, read from the same grants the route reads.
    hasCapability: async (_user, capability) => held.has(capability),
    unowned: (ids) => connections.unowned(ids),
    claim: (id) => connections.claim(id),
    adopted: (id) => connections.adopted(id),
    release: (id) => connections.release(id),
    removeAllPermissions: async () => undefined,
    owners: async () => new Map(),
    permissionsMap: async ({ userId, resourceIds }) =>
      new Map(
        resourceIds.map((resource) => [
          resource,
          entries
            .filter(
              (e) =>
                e.resource === resource && (e.type === PrincipalType.PUBLIC || e.id === userId),
            )
            .reduce((bits, e) => bits | e.bits, 0),
        ]),
      ),
  } as ConnectionSharingDeps;
  return createConnectionSharing(deps);
}

/** Leaves the connection shared with its owner alone, as an owner narrowing a share does. */
async function narrow(connection: Connection): Promise<void> {
  await sharing.usable(connection, { id: OWNER, role: 'OPS', tenantId: TENANT });
  entries = entries.filter(
    (e) => !(e.resource === connection.resourceId && e.type === PrincipalType.PUBLIC),
  );
}

const as = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
  tenantStorage.run({ tenantId }, fn);

async function bound(installation: string, tenantId = TENANT): Promise<Connection> {
  const result = await as(tenantId, () =>
    connections.bind({
      provider: 'github',
      installation,
      account: { id: `acct-${installation}`, name: 'example-org' },
      createdBy: OWNER,
    }),
  );
  if (!result.ok) {
    throw new Error('the install was already bound');
  }
  return result.value;
}

const subscribed = (connection: string, user = OWNER, enabled = true, tenantId = TENANT) =>
  as(tenantId, () =>
    subscriptions.create(user, {
      connection,
      agentId: 'agent_1',
      events: ['github.pull_request_review.submitted'],
      target: 'new',
      prompt: 'Read the review.',
      actors: 'write',
      bots: false,
      enabled,
      watch: true,
    }),
  );

const watching = (connection: string, conversationId: string, user = OWNER, now = NOW) =>
  as(TENANT, () =>
    watches.add(
      user,
      {
        conversationId,
        agentId: 'agent_1',
        subscription: 'sub_1',
        connection,
        item: 'github:pr:101#7',
        label: 'example-org/widgets#7',
        url: 'https://github.com/example-org/widgets/pull/7',
      },
      { max: 5, ttlMs: 14 * DAY, now: new Date(now) },
    ),
  );

function build(
  user: Partial<IUser> | null = { id: OWNER, role: 'OPS', tenantId: TENANT },
  eventsUse?: boolean,
) {
  const handlers = createSetupHandlers({
    has,
    connections,
    subscriptions,
    watches,
    usable: (connection, user) => sharing.usable(connection, user),
    describe: (listed, user) => sharing.describe(listed, user),
    now: () => NOW,
    ...(eventsUse != null && {
      getRoleByName: async () =>
        ({
          permissions: { [PermissionTypes.AGENT_EVENTS]: { [Permissions.USE]: eventsUse } },
        }) as never,
    }),
  });
  const app = express();
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (user == null) {
      return next();
    }
    (req as Request & { user?: Partial<IUser> }).user = user;
    tenantStorage.run({ tenantId: user.tenantId }, next);
  });
  const as = (handler: unknown) => handler as express.RequestHandler;
  app.get('/access', as(handlers.access));
  app.get('/connections/:id/usage', as(handlers.usage));
  app.get(
    '/listed',
    as(handlers.listable),
    as((_req: Request, res: Response) => res.json({ listed: true })),
  );
  return app;
}

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  connections = createConnections(mongoose);
  subscriptions = createSubscriptions(mongoose);
  watches = createWatches(mongoose);
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  await mongoose.connection.db?.dropDatabase();
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
  held = new Set();
  has = jest.fn(async (_user, capability) => held.has(capability));
  entries = [];
  sharing = share();
});

describe('access', () => {
  it.each([
    ['no event grant', [], { read: false, manage: false, use: false }],
    ['the read grant', [SystemCapabilities.READ_EVENTS], { read: true, manage: false, use: false }],
    [
      'both grants',
      [SystemCapabilities.READ_EVENTS, SystemCapabilities.MANAGE_EVENTS],
      { read: true, manage: true, use: false },
    ],
  ])('reports %s as the grant check answers it', async (_name, grants, expected) => {
    held = new Set(grants);

    const res = await request(build()).get('/access');

    expect(res.status).toBe(200);
    expect(res.body).toEqual(expected);
  });

  it('asks about the caller in their own tenant, and about nobody else', async () => {
    await request(build({ id: OTHER, role: 'OPS', tenantId: STRANGER })).get('/access');

    expect(has.mock.calls.map(([user, capability]) => [user, capability])).toEqual([
      [
        { id: OTHER, role: 'OPS', tenantId: STRANGER, idOnTheSource: null },
        SystemCapabilities.READ_EVENTS,
      ],
      [
        { id: OTHER, role: 'OPS', tenantId: STRANGER, idOnTheSource: null },
        SystemCapabilities.MANAGE_EVENTS,
      ],
    ]);
  });

  it('refuses a request nobody signed without asking for a grant', async () => {
    const res = await request(build(null)).get('/access');

    expect(res.status).toBe(401);
    expect(has).not.toHaveBeenCalled();
  });

  it('answers a failed grant check as a failure, never as a grant', async () => {
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    has.mockRejectedValue(new Error('store down: mongodb://user:secret@host'));

    const res = await request(build()).get('/access');

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Failed to read event access' });
    expect(JSON.stringify(error.mock.calls)).not.toContain('secret');
    error.mockRestore();
  });
});

describe('usage', () => {
  // The route lets in a holder of `read:events`, or of the agent events permission.
  beforeEach(() => held.add(SystemCapabilities.READ_EVENTS));

  it("counts every owner's subscriptions and live watches on the connection", async () => {
    const connection = await bound('4400');
    const elsewhere = await bound('4401');
    await subscribed(connection.id);
    await subscribed(connection.id, OTHER);
    await subscribed(connection.id, OWNER, false);
    await subscribed(elsewhere.id);
    await watching(connection.id, 'convo_1');
    await watching(connection.id, 'convo_2', OTHER);
    // One that ended before now.
    await watching(connection.id, 'convo_3', OWNER, NOW - 15 * DAY);
    await watching(elsewhere.id, 'convo_4');

    const res = await request(build()).get(`/connections/${connection.id}/usage`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ subscriptions: 3, watches: 2 });
  });

  it('answers zero for a connection nothing listens to', async () => {
    const connection = await bound('4400');

    const res = await request(build()).get(`/connections/${connection.id}/usage`);

    expect(res.body).toEqual({ subscriptions: 0, watches: 0 });
  });

  it("does not find another tenant's connection, or count what listens to it", async () => {
    const theirs = await bound('4400', STRANGER);
    await subscribed(theirs.id, OTHER, true, STRANGER);
    const count = jest.spyOn(subscriptions, 'count');

    const res = await request(build()).get(`/connections/${theirs.id}/usage`);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Connection not found', code: 'CONNECTION_NOT_FOUND' });
    expect(count).not.toHaveBeenCalled();
    count.mockRestore();
  });

  describe('held to who the connection is shared with', () => {
    const reader = { id: OTHER, role: 'OPS', tenantId: TENANT };

    it('answers a connection not shared with the caller exactly as one that does not exist', async () => {
      const connection = await bound('4400');
      await subscribed(connection.id);
      await watching(connection.id, 'convo_1');
      await narrow(connection);
      const count = jest.spyOn(subscriptions, 'count');

      const hidden = await request(build(reader)).get(`/connections/${connection.id}/usage`);
      const absent = await request(build(reader)).get(
        '/connections/conn_00000000-0000-4000-8000-000000000000/usage',
      );

      expect(hidden.status).toBe(404);
      expect(hidden.body).toEqual({ error: 'Connection not found', code: 'CONNECTION_NOT_FOUND' });
      expect(absent.status).toBe(hidden.status);
      expect(absent.body).toEqual(hidden.body);
      expect(count).not.toHaveBeenCalled();
      count.mockRestore();
    });

    it('counts for a reader the connection is shared with', async () => {
      const connection = await bound('4400');
      await subscribed(connection.id);
      await narrow(connection);
      entries.push({
        type: PrincipalType.USER,
        id: OTHER,
        resource: connection.resourceId as string,
        bits: 1,
      });

      const res = await request(build(reader)).get(`/connections/${connection.id}/usage`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ subscriptions: 1, watches: 0 });
    });

    it('counts any connection in the tenant for a holder of manage:events', async () => {
      const connection = await bound('4400');
      await subscribed(connection.id);
      await narrow(connection);
      held.add(SystemCapabilities.MANAGE_EVENTS);

      const res = await request(build(reader)).get(`/connections/${connection.id}/usage`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ subscriptions: 1, watches: 0 });
    });

    it("does not find another tenant's connection for a holder of manage:events", async () => {
      const theirs = await bound('4400', STRANGER);
      held.add(SystemCapabilities.MANAGE_EVENTS);

      const res = await request(build(reader)).get(`/connections/${theirs.id}/usage`);

      expect(res.status).toBe(404);
      expect(res.body.code).toBe('CONNECTION_NOT_FOUND');
    });
  });

  describe('for one who sets events up through the agent events permission alone', () => {
    const member = { id: OTHER, role: 'USER', tenantId: TENANT };
    beforeEach(() => held.delete(SystemCapabilities.READ_EVENTS));
    /** Makes the connection a token connection, as adding one with a token does. */
    const tokened = (connection: Connection) =>
      mongoose.models.AgentEventConnection.updateOne(
        { id: connection.id },
        { $set: { kind: 'github_token' } },
      );

    it('counts for a token connection they may remove, before they remove it', async () => {
      const connection = await bound('4400');
      await tokened(connection);
      await subscribed(connection.id, OTHER);
      await narrow(connection);
      entries.push({
        type: PrincipalType.USER,
        id: OTHER,
        resource: connection.resourceId as string,
        bits: PermissionBits.VIEW | PermissionBits.DELETE,
      });

      const res = await request(build(member, true)).get(`/connections/${connection.id}/usage`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ subscriptions: 1, watches: 0 });
    });

    it('tells nothing of one they may only use, or of an install shared with them', async () => {
      const token = await bound('4400');
      await tokened(token);
      const install = await bound('4401');
      for (const connection of [token, install]) {
        await narrow(connection);
        entries.push({
          type: PrincipalType.USER,
          id: OTHER,
          resource: connection.resourceId as string,
          bits: connection === install ? 15 : PermissionBits.VIEW,
        });
      }
      const count = jest.spyOn(subscriptions, 'count');

      for (const connection of [token, install]) {
        const res = await request(build(member, true)).get(`/connections/${connection.id}/usage`);
        expect(res.status).toBe(404);
        expect(res.body.code).toBe('CONNECTION_NOT_FOUND');
      }
      expect(count).not.toHaveBeenCalled();
      count.mockRestore();
    });
  });

  it.each(['conn_1', 'x', `${'conn_'}${'a'.repeat(200)}`])(
    'refuses %s as a connection id before reading anything',
    async (id) => {
      const get = jest.spyOn(connections, 'get');

      const res = await request(build()).get(`/connections/${id}/usage`);

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('CONNECTION_INVALID');
      expect(get).not.toHaveBeenCalled();
      get.mockRestore();
    },
  );

  it('refuses a request nobody signed', async () => {
    const connection = await bound('4400');

    const res = await request(build(null)).get(`/connections/${connection.id}/usage`);

    expect(res.status).toBe(401);
  });

  it('answers a store failure as a failure without its text', async () => {
    const connection = await bound('4400');
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const count = jest
      .spyOn(subscriptions, 'count')
      .mockRejectedValue(new Error('mongodb://user:secret@host is down'));

    const res = await request(build()).get(`/connections/${connection.id}/usage`);

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Failed to read connection usage' });
    expect(JSON.stringify(error.mock.calls)).not.toContain('secret');
    count.mockRestore();
    error.mockRestore();
  });
});

describe('who may list connections', () => {
  it('lets the agent events permission list without a grant, and says so', async () => {
    const app = build(undefined, true);
    expect((await request(app).get('/access')).body).toEqual({
      read: false,
      manage: false,
      use: true,
    });
    expect((await request(app).get('/listed')).body).toEqual({ listed: true });
  });

  it('lets the read grant list, and refuses someone with neither', async () => {
    expect((await request(build(undefined, false)).get('/listed')).status).toBe(403);
    held.add(SystemCapabilities.READ_EVENTS);
    expect((await request(build(undefined, false)).get('/listed')).status).toBe(200);
    expect((await request(build(null)).get('/listed')).status).toBe(401);
  });
});
