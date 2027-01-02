import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  FileSources,
  Permissions,
  PermissionTypes,
  SUBSCRIPTION_SHAPES,
} from 'librechat-data-provider';
import {
  tenantStorage,
  createConnections,
  createSubscriptions,
  createSubscriptionGrantStorage,
} from '@librechat/data-schemas';
import type {
  IUser,
  Connections,
  Subscriptions,
  RunGrantStorage,
  ChatProjectGrant,
  ChatProjectViewer,
} from '@librechat/data-schemas';
import type {
  Connection,
  Subscription,
  RunGrantView,
  SubscriptionIdentity,
} from 'librechat-data-provider';
import type { NextFunction, Request, Response } from 'express';
import type { SubscriptionHandlersDeps, TokenUpkeep } from './handlers';
import type { RunGrantService } from '~/agents/authority/service';
import type { AgentAccess } from '~/schedules/access';
import type { SubscriptionHost } from './subject';
import { createSubscriptionHandlers } from './handlers';
import { ACTOR_RULES } from './controls';

// A webhook source's secret is encrypted with a key the store reads when it loads.
jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY = process.env.CREDS_KEY || 'c'.repeat(64);
  return jest.requireActual('@librechat/data-schemas');
});

const DB_SETUP_TIMEOUT_MS = 60_000;
const OWNER = new mongoose.Types.ObjectId().toString();
const OTHER = new mongoose.Types.ObjectId().toString();
const AGENT = 'agent_root';

let server: MongoMemoryServer;
let subscriptions: Subscriptions;
let connections: Connections;
let storage: RunGrantStorage<SubscriptionIdentity>;
let access: jest.Mock<Promise<AgentAccess>, [string, IUser]>;
let view: jest.Mock<Promise<RunGrantView>, [SubscriptionIdentity]>;
let grantStates: jest.MockedFunction<SubscriptionHost['grantStates']>;
/** Which connections are shared with whom; every one with everyone unless a test says. */
let usable: jest.Mock<Promise<boolean>, [Connection, IUser]>;
let app: express.Express;

/** Each request acts as the user its headers name, in that user's tenant as the app scopes it. */
function build(
  rules?: number,
  tokens?: TokenUpkeep,
  extra?: Pick<SubscriptionHandlersDeps, 'projects' | 'getAppConfig' | 'watches'>,
): express.Express {
  const handlers = createSubscriptionHandlers({
    subscriptions,
    connections,
    access,
    grants: () => ({ view }) as unknown as RunGrantService<SubscriptionIdentity>,
    grantStates,
    ...(rules != null && { bounds: async () => ({ listed: 20, rules }) }),
    usable,
    visible: async (ids) => new Set(ids),
    ...(tokens && { tokens }),
    ...extra,
  });
  const server = express();
  server.use(express.json());
  server.use((req: Request, _res: Response, next: NextFunction) => {
    const tenantId = req.header('x-tenant') || undefined;
    if (!req.header('x-anonymous'))
      (req as Request & { user: Partial<IUser> }).user = {
        id: req.header('x-user') ?? OWNER,
        role: 'USER',
        ...(tenantId && { tenantId }),
      };
    // `x-unscoped`: the user has a tenant but none is in scope, so the store does not narrow.
    if (tenantId && !req.header('x-unscoped')) tenantStorage.run({ tenantId }, next);
    else next();
  });
  const as = (handler: unknown) => handler as express.RequestHandler;
  server.get('/connections', as(handlers.connections));
  server.get('/subscriptions', as(handlers.list));
  server.get('/subscriptions/grants', as(handlers.grants));
  server.post('/subscriptions', as(handlers.create));
  server.patch('/subscriptions/:id', as(handlers.update));
  server.delete('/subscriptions/:id', as(handlers.remove));
  server.get('/subscriptions/:id/grant', as(handlers.grant.get));
  server.post('/subscriptions/:id/grant', as(handlers.grant.confirm));
  server.delete('/subscriptions/:id/grant', as(handlers.grant.revoke));
  return server;
}

const bind = async (tenantId?: string, installation = '4242') => {
  const write = () =>
    connections.bind({
      provider: 'github',
      installation,
      account: { id: '99', name: 'acme' },
      createdBy: OWNER,
    });
  const bound = tenantId ? await tenantStorage.run({ tenantId }, write) : await write();
  if (!bound.ok) throw new Error('connection was not bound');
  return bound.value.id;
};

/** A Linear workspace bound to the caller's tenant, as its connection. */
const bindLinear = async () => {
  const bound = await connections.bind({
    provider: 'linear',
    installation: 'dc844923-f9a4-40a3-825c-dea7747e57d6',
    account: { id: 'dc844923-f9a4-40a3-825c-dea7747e57d6', name: 'Example workspace' },
    createdBy: OWNER,
  });
  if (!bound.ok) throw new Error('connection was not bound');
  return bound.value.id;
};

const body = (connection: string, overrides: Record<string, unknown> = {}) => {
  const events = overrides.events as string[] | undefined;
  const isGitHub = events == null || events.every((event) => event.startsWith('github.'));
  return {
    connection,
    agentId: AGENT,
    events: ['github.pull_request_review.submitted'],
    ...(isGitHub && !('filters' in overrides) && { filters: { repositories: ['acme/widgets'] } }),
    prompt: 'Review the feedback and push a fix.',
    ...overrides,
  };
};

const create = (connection: string, overrides: Record<string, unknown> = {}, user = OWNER) =>
  request(app).post('/subscriptions').set('x-user', user).send(body(connection, overrides));

const stored = () => mongoose.models.AgentEventSubscription.countDocuments({});

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  subscriptions = createSubscriptions(mongoose);
  connections = createConnections(mongoose);
  storage = createSubscriptionGrantStorage(mongoose);
  await mongoose.models.AgentEventSubscription.deleteMany({});
  await mongoose.models.AgentEventConnection.deleteMany({});
  access = jest.fn<Promise<AgentAccess>, [string, IUser]>(async () => 'ok');
  usable = jest.fn<Promise<boolean>, [Connection, IUser]>(async () => true);
  view = jest.fn<Promise<RunGrantView>, [SubscriptionIdentity]>(
    async () => ({ state: 'missing' }) as RunGrantView,
  );
  grantStates = jest.fn<
    ReturnType<SubscriptionHost['grantStates']>,
    Parameters<SubscriptionHost['grantStates']>
  >(async () => ({ states: {} }));
  app = build();
});

describe('choosing a chat project', () => {
  const project = new mongoose.Types.ObjectId().toString();
  const tenantId = new mongoose.Types.ObjectId().toString();
  const getChatProjectGrant = jest.fn(
    async (viewer: ChatProjectViewer, id: string): Promise<ChatProjectGrant | null> =>
      viewer.id === OWNER && !viewer.tenantId && id === project
        ? {
            project: { name: 'Project', user: OWNER, conversationCount: 0 },
            owner: true,
            permissions: 15,
          }
        : null,
  );
  const getRoleByName = jest.fn(async () => ({
    permissions: { [PermissionTypes.PROJECTS]: { [Permissions.USE]: true } },
  }));

  beforeEach(() => {
    getChatProjectGrant.mockClear();
    getRoleByName.mockClear();
    app = build(undefined, undefined, {
      projects: { getChatProjectGrant, getRoleByName },
      getAppConfig: async () => ({
        config: {},
        fileStrategy: FileSources.local,
        imageOutputType: 'png',
        endpoints: { agents: { events: { enabled: true, projectSelection: true } } },
      }),
    });
  });

  it('advertises only opt-in support and older clients can create an unscoped subscription', async () => {
    const connection = await bind();
    expect(
      (await request(app).get('/connections')).body.connections[0].shape.projectSelection,
    ).toBe(true);
    app = build(undefined, undefined, { projects: { getChatProjectGrant, getRoleByName } });
    expect((await request(app).get('/connections')).body.connections[0].shape).not.toHaveProperty(
      'projectSelection',
    );
    expect((await create(connection, { chatProjectId: project })).body).toEqual({
      code: 'project_selection_unavailable',
    });
    expect((await create(connection)).status).toBe(201);
    expect(getChatProjectGrant).not.toHaveBeenCalled();
  });

  it('rejects foreign, missing, cross-tenant and revoked destinations without writing', async () => {
    const connection = await bind();
    const wrongTenant = await bind(tenantId, '4243');
    expect((await create(connection, { chatProjectId: project }, OTHER)).status).toBe(404);
    expect(
      (await create(connection, { chatProjectId: new mongoose.Types.ObjectId().toString() }))
        .status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .post('/subscriptions')
          .set('x-tenant', tenantId)
          .send(body(wrongTenant, { chatProjectId: project }))
      ).status,
    ).toBe(404);
    getRoleByName.mockResolvedValueOnce({
      permissions: { [PermissionTypes.PROJECTS]: { [Permissions.USE]: false } },
    });
    expect((await create(connection, { chatProjectId: project })).body).toEqual({
      code: 'project_unavailable',
    });
    expect(await stored()).toBe(0);
  });

  it('round-trips the project, preserves omission, and fences both a replacement and a clear', async () => {
    const connection = await bind();
    const created = await create(connection, { chatProjectId: project });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ chatProjectId: project, revision: 0 });
    const path = `/subscriptions/${created.body.id}`;
    const edited = await request(app).patch(path).send({ prompt: 'Updated.', expectedRevision: 0 });
    expect(edited.body).toMatchObject({ chatProjectId: project, revision: 1 });
    const stale = await request(app).patch(path).send({ chatProjectId: null, expectedRevision: 0 });
    expect(stale.status).toBe(409);
    getChatProjectGrant.mockResolvedValueOnce(null);
    const unavailable = await request(app).patch(path).send({ enabled: true, expectedRevision: 1 });
    expect(unavailable.body).toEqual({ code: 'project_unavailable' });
    const cleared = await request(app)
      .patch(path)
      .send({ chatProjectId: null, expectedRevision: 1 });
    expect(cleared.status).toBe(200);
    expect(cleared.body).not.toHaveProperty('chatProjectId');
    expect(await subscriptions.get(created.body.id, OWNER)).toMatchObject({ revision: 2 });
    expect(await subscriptions.get(created.body.id, OWNER)).not.toHaveProperty('chatProjectId');
  });
});

describe('creating a subscription', () => {
  it("stores it for the caller, with the deployment's actor rule when none is chosen", async () => {
    const connection = await bind();
    const res = await create(connection);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      user: OWNER,
      connection,
      agentId: AGENT,
      actors: 'write',
      bots: false,
      target: 'new',
      enabled: true,
      revision: 0,
    });
    expect(access).toHaveBeenCalledWith(AGENT, expect.objectContaining({ id: OWNER }));
    const listed = await request(app).get('/subscriptions').query({ agentId: AGENT });
    expect(listed.body.subscriptions.map((s: Subscription) => s.id)).toEqual([res.body.id]);
  });

  it('stores and clears owner-selected workspaces without accepting duplicate machines', async () => {
    const connection = await bind();
    const codeWorkspaces = [
      { environmentId: 'byom', workspaceId: 'librechat', additionalWorkspaceIds: ['agents'] },
    ];
    const created = await create(connection, { codeWorkspaces });
    expect(created.status).toBe(201);
    expect((await subscriptions.get(created.body.id, OWNER))?.codeWorkspaces).toEqual(
      codeWorkspaces,
    );
    expect(
      (await create(connection, { codeWorkspaces: [...codeWorkspaces, ...codeWorkspaces] })).status,
    ).toBe(400);
    const cleared = await request(app)
      .patch(`/subscriptions/${created.body.id}`)
      .send({ codeWorkspaces: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body).not.toHaveProperty('codeWorkspaces');
  });

  it('keeps an actor rule the owner chose', async () => {
    const res = await create(await bind(), { actors: 'linked', bots: true });
    expect(res.body).toMatchObject({ actors: 'linked', bots: true });
  });

  it("groups a new subscription's runs by item when it does not say, and keeps a grouping it chose", async () => {
    const connection = await bind();
    const plain = await create(connection);
    expect(plain.body.group).toEqual({ by: 'item' });
    const chosen = await create(connection, { group: { by: 'repository', only: true } });
    expect(chosen.status).toBe(201);
    expect(chosen.body.group).toEqual({ by: 'repository', only: true });
    const linear = await create(await bindLinear(), {
      events: ['linear.issue.update'],
      actors: 'any',
    });
    expect(linear.body.group).toEqual({ by: 'item' });
  });

  it('accepts opt-in group windows only with a broader grouping and no reply', async () => {
    const connection = await bind();
    const window = { ms: 5000, scope: 'group' };
    expect((await create(connection, { window })).status).toBe(400);
    expect(
      (await create(connection, { window, group: { by: 'single' }, after: [{ kind: 'reply' }] }))
        .status,
    ).toBe(400);
    const codeWorkspaces = [{ environmentId: 'byom', workspaceId: 'librechat' }];
    const made = await create(connection, { window, group: { by: 'repository' }, codeWorkspaces });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ window, codeWorkspaces, revision: 0 });
    const patch = (edit: object) => request(app).patch(`/subscriptions/${made.body.id}`).send(edit);
    expect((await patch({ group: { by: 'item' } })).status).toBe(400);
    expect((await patch({ after: [{ kind: 'reply' }] })).status).toBe(400);
    const edited = await patch({ window: null, after: [{ kind: 'reply' }], expectedRevision: 0 });
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({ codeWorkspaces, revision: 1 });
    expect((await patch({ codeWorkspaces: null, expectedRevision: 0 })).status).toBe(409);
    expect((await patch({ window })).status).toBe(400);
  });

  it('lets an owner change or clear the grouping, and refuses one the provider has no key for', async () => {
    const created = await create(await bind());
    const id = created.body.id as string;
    const moved = await request(app)
      .patch(`/subscriptions/${id}`)
      .set('x-user', OWNER)
      .send({ group: { by: 'single' }, expectedRevision: 0 });
    expect(moved.status).toBe(200);
    expect(moved.body.group).toEqual({ by: 'single' });
    const cleared = await request(app)
      .patch(`/subscriptions/${id}`)
      .set('x-user', OWNER)
      .send({ group: null, expectedRevision: 1 });
    expect(cleared.status).toBe(200);
    expect(cleared.body.group).toBeUndefined();
    const unknown = await request(app)
      .patch(`/subscriptions/${id}`)
      .set('x-user', OWNER)
      .send({ group: { by: 'branch' } });
    expect(unknown.status).toBe(400);
  });

  it('lets an owner ask for the answer to be posted back, change their mind, and says it can', async () => {
    const created = await create(await bind(), { after: [{ kind: 'reply' }] });
    expect(created.status).toBe(201);
    expect(created.body.after).toEqual([{ kind: 'reply' }]);
    const id = created.body.id as string;
    const cleared = await request(app)
      .patch(`/subscriptions/${id}`)
      .set('x-user', OWNER)
      .send({ after: null, expectedRevision: 0 });
    expect(cleared.status).toBe(200);
    expect(cleared.body.after).toBeUndefined();
    const twice = await request(app)
      .patch(`/subscriptions/${id}`)
      .set('x-user', OWNER)
      .send({ after: [{ kind: 'reply' }, { kind: 'reply' }] });
    expect(twice.status).toBe(400);
    const listed = await request(app).get('/subscriptions').query({ agentId: AGENT });
    expect(listed.body.reply).toBe(true);
  });

  it('says beside the list which actor rules an event can be held to here', async () => {
    // With nothing stored, and with a subscription stored under a rule that is not decided:
    // the answer is the deployment's, and the stored rule stays what the owner chose.
    const empty = await request(app).get('/subscriptions').query({ agentId: AGENT });
    expect(empty.body.actors).toEqual([...ACTOR_RULES]);
    await create(await bind(), { actors: 'linked' });
    const listed = await request(app).get('/subscriptions').query({ agentId: AGENT });
    expect(listed.body.actors).toEqual(['write', 'any']);
    expect(listed.body.actors).not.toContain('linked');
    expect(listed.body.subscriptions.map((s: Subscription) => s.actors)).toEqual(['linked']);
  });

  it.each([
    ['an event the catalog does not list', { events: ['github.push'] }],
    ['no events', { events: [] }],
    ['an empty prompt', { prompt: '  ' }],
    ['a target that is not a new conversation', { target: 'item' }],
    ['a field it does not know', { owner: OTHER }],
  ])('refuses %s and stores nothing', async (_case, overrides) => {
    const res = await create(await bind(), overrides);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: 'subscription_invalid' });
    expect(await stored()).toBe(0);
  });

  it.each<AgentAccess>(['forbidden', 'missing'])(
    'refuses an agent the caller may not run (%s)',
    async (answer) => {
      access.mockResolvedValue(answer);
      const res = await create(await bind());
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ code: 'agent_unavailable' });
      expect(await stored()).toBe(0);
    },
  );

  it('returns a specific refusal at the configured cap and still allows existing edits', async () => {
    let maxPerUser = 1;
    app = build(undefined, undefined, {
      getAppConfig: async () => ({
        config: {},
        fileStrategy: FileSources.local,
        imageOutputType: 'png',
        endpoints: { agents: { events: { enabled: true, maxPerUser } } },
      }),
    });
    const connection = await bind();
    const created = await create(connection);
    expect(created.status).toBe(201);
    const refused = await create(connection);
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({ code: 'subscription_limit' });
    maxPerUser = 0;
    const path = `/subscriptions/${created.body.id}`;
    expect((await request(app).patch(path).send({ enabled: false })).status).toBe(200);
    expect((await request(app).patch(path).send({ enabled: true })).status).toBe(200);
    expect((await request(app).delete(path)).status).toBe(204);
    expect((await create(connection)).body).toEqual({ code: 'subscription_limit' });
  });

  it('refuses a connection that does not exist', async () => {
    const res = await create('conn_missing');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'connection_not_found' });
    expect(await stored()).toBe(0);
  });

  it("refuses another tenant's connection", async () => {
    const theirs = await bind('tenant-a');
    const res = await request(app)
      .post('/subscriptions')
      .set('x-tenant', 'tenant-b')
      .send(body(theirs));
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'connection_not_found' });
    expect(await stored()).toBe(0);
  });

  it('answers an unexpected failure with a code and nothing it was sent', async () => {
    const connection = await bind();
    access.mockRejectedValue(new Error('acl store down: Review the feedback'));
    const res = await create(connection);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ code: 'subscription_unavailable' });
    expect(JSON.stringify(res.body)).not.toContain('Review the feedback');
  });
});

describe("another owner's subscription", () => {
  it('is not listed, edited, deleted or its grant read, and is left as it was', async () => {
    const connection = await bind();
    const theirs = (await create(connection, {}, OTHER)).body as Subscription;
    const listed = await request(app).get('/subscriptions');
    expect(listed.body.subscriptions).toEqual([]);
    const edited = await request(app)
      .patch(`/subscriptions/${theirs.id}`)
      .send({ prompt: 'Something else.' });
    expect(edited.status).toBe(404);
    expect(edited.body).toEqual({ code: 'subscription_not_found' });
    const deleted = await request(app).delete(`/subscriptions/${theirs.id}`);
    expect(deleted.status).toBe(404);
    const grant = await request(app).get(`/subscriptions/${theirs.id}/grant`);
    expect(grant.status).toBe(404);
    expect(grant.body).toEqual({ code: 'consent_not_found' });
    const confirmed = await request(app)
      .post(`/subscriptions/${theirs.id}/grant`)
      .send({ expectedRevision: null, allow: {} });
    expect(confirmed.status).toBe(404);
    const revoked = await request(app)
      .delete(`/subscriptions/${theirs.id}/grant`)
      .send({ expectedRevision: 'grant-1' });
    expect(revoked.status).toBe(404);
    expect(view).not.toHaveBeenCalled();
    expect(await subscriptions.get(theirs.id, OTHER)).toMatchObject({
      prompt: theirs.prompt,
      revision: 0,
    });
  });

  it("is not reached from another tenant, even by its owner's id", async () => {
    const connection = await bind('tenant-a');
    const res = await request(app)
      .post('/subscriptions')
      .set('x-tenant', 'tenant-a')
      .send(body(connection));
    const id = (res.body as Subscription).id;
    const as = (call: request.Test) => call.set('x-tenant', 'tenant-b');
    expect((await as(request(app).get('/subscriptions'))).body.subscriptions).toEqual([]);
    expect(
      (await as(request(app).patch(`/subscriptions/${id}`).send({ enabled: false }))).status,
    ).toBe(404);
    expect((await as(request(app).delete(`/subscriptions/${id}`))).status).toBe(404);
    expect((await as(request(app).get(`/subscriptions/${id}/grant`))).status).toBe(404);
    const left = await tenantStorage.run({ tenantId: 'tenant-a' }, () =>
      subscriptions.get(id, OWNER),
    );
    expect(left).toMatchObject({ enabled: true, revision: 0 });
  });
});

describe('where no tenant is in scope and the store hands everything over', () => {
  it("still keeps another tenant's subscriptions and connections from the caller", async () => {
    const connection = await bind('tenant-a', '1');
    const made = await tenantStorage.run({ tenantId: 'tenant-a' }, () =>
      subscriptions.create(OWNER, {
        connection,
        agentId: AGENT,
        events: ['github.pull_request_review.submitted'],
        target: 'new',
        prompt: 'Review the feedback.',
        actors: 'write',
        bots: false,
        enabled: true,
      }),
    );
    const as = (call: request.Test) => call.set('x-tenant', 'tenant-b').set('x-unscoped', '1');
    expect((await subscriptions.list(OWNER)).map((s) => s.id)).toEqual([made.id]);
    expect((await as(request(app).get('/subscriptions'))).body.subscriptions).toEqual([]);
    expect((await as(request(app).get('/connections'))).body.connections).toEqual([]);
    const edited = await as(
      request(app).patch(`/subscriptions/${made.id}`).send({ enabled: false }),
    );
    expect(edited.status).toBe(404);
    expect((await as(request(app).delete(`/subscriptions/${made.id}`))).status).toBe(404);
    expect((await as(request(app).get(`/subscriptions/${made.id}/grant`))).status).toBe(404);
    expect(await subscriptions.get(made.id)).toMatchObject({ enabled: true, revision: 0 });
  });
});

describe('editing a subscription', () => {
  it('moves its revision, and refuses an edit made from an older one', async () => {
    const made = (await create(await bind())).body as Subscription;
    const first = await request(app)
      .patch(`/subscriptions/${made.id}`)
      .send({ prompt: 'Only reply when asked.', expectedRevision: 0 });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ prompt: 'Only reply when asked.', revision: 1 });
    const stale = await request(app)
      .patch(`/subscriptions/${made.id}`)
      .send({ prompt: 'Something else.', expectedRevision: 0 });
    expect(stale.status).toBe(409);
    expect(stale.body).toEqual({ code: 'subscription_conflict' });
  });

  it('refuses events outside the catalog and an edit that changes nothing', async () => {
    const made = (await create(await bind())).body as Subscription;
    for (const edit of [{ events: ['github.push'] }, { expectedRevision: 0 }, {}]) {
      const res = await request(app).patch(`/subscriptions/${made.id}`).send(edit);
      expect(res.status).toBe(400);
    }
    expect((await subscriptions.get(made.id, OWNER))?.revision).toBe(0);
  });

  it('lets an owner who lost the agent turn it off, and nothing else', async () => {
    const made = (await create(await bind())).body as Subscription;
    access.mockResolvedValue('forbidden');
    const prompt = await request(app)
      .patch(`/subscriptions/${made.id}`)
      .send({ prompt: 'Something else.' });
    expect(prompt.status).toBe(403);
    const off = await request(app).patch(`/subscriptions/${made.id}`).send({ enabled: false });
    expect(off.status).toBe(200);
    expect(off.body.enabled).toBe(false);
  });

  it('leaves the grant behind on a content edit, and carries it on turning it off', async () => {
    const made = (await create(await bind())).body as Subscription;
    const identity: SubscriptionIdentity = {
      subscriptionId: made.id,
      ownerId: OWNER,
      tenantId: null,
      agentId: AGENT,
      invocationMode: 'delegated',
    };
    const committed = await storage.confirmRunGrant({
      identity,
      expectedConfigRevision: 0,
      expectedRevision: null,
      enrollment: {
        version: 1,
        scheduleRevision: 0,
        revision: 'grant-1',
        consents: [],
        everything: true,
        grantedAtMs: Date.now(),
        absoluteExpiresAtMs: Date.now() + 3_600_000,
      },
    });
    expect(committed).toBeTruthy();
    /** What the grant service reads to call a grant `changed`: it was made for another revision. */
    const behind = async () => {
      const snapshot = await storage.readRunGrant(identity);
      return snapshot?.enrollment?.scheduleRevision !== snapshot?.configRevision;
    };
    await request(app).patch(`/subscriptions/${made.id}`).send({ enabled: false });
    expect(await behind()).toBe(false);
    await request(app).patch(`/subscriptions/${made.id}`).send({ prompt: 'Something else.' });
    expect(await behind()).toBe(true);
  });
});

describe('the grant', () => {
  it("reads the caller's subscription's grant as that subscription", async () => {
    const made = (await create(await bind())).body as Subscription;
    const res = await request(app).get(`/subscriptions/${made.id}/grant`);
    expect(res.status).toBe(200);
    expect(view).toHaveBeenCalledWith({
      subscriptionId: made.id,
      ownerId: OWNER,
      tenantId: null,
      agentId: AGENT,
      invocationMode: 'delegated',
    });
  });

  it("reads every grant of the caller's subscriptions together, as the caller", async () => {
    grantStates.mockResolvedValueOnce({
      states: { one: 'missing', two: 'active' },
      ends: { two: 1 },
    });
    const res = await request(app).get('/subscriptions/grants').set('x-tenant', 'tenant-a');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ states: { one: 'missing', two: 'active' }, ends: { two: 1 } });
    expect(grantStates).toHaveBeenCalledWith({ ownerId: OWNER, tenantId: 'tenant-a' });
    await request(app).get('/subscriptions/grants').set('x-user', OTHER);
    expect(grantStates).toHaveBeenLastCalledWith({ ownerId: OTHER, tenantId: null });
  });

  it('answers an unexpected failure with its code alone', async () => {
    grantStates.mockRejectedValueOnce(new Error('acl store down at mongodb://secret'));
    const res = await request(app).get('/subscriptions/grants');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ code: 'subscription_unavailable' });
  });

  it('refuses a caller who is not signed in', async () => {
    const res = await request(app).get('/subscriptions/grants').set('x-anonymous', '1');
    expect(res.status).toBe(404);
    expect(grantStates).not.toHaveBeenCalled();
  });
});

describe('deleting a subscription', () => {
  it("deletes the caller's own", async () => {
    const made = (await create(await bind())).body as Subscription;
    expect((await request(app).delete(`/subscriptions/${made.id}`)).status).toBe(204);
    expect(await stored()).toBe(0);
    expect((await request(app).delete(`/subscriptions/${made.id}`)).status).toBe(404);
  });
});

describe("the agent's own entry for followed items", () => {
  it('cannot be turned into one that starts chats', async () => {
    const entry = await subscriptions.create(OWNER, {
      agentId: AGENT,
      connection: (await bind()).toString(),
      events: ['github.pull_request.closed'],
      target: 'new',
      prompt: 'Go on',
      actors: 'write',
      bots: false,
      enabled: true,
      watch: true,
      group: { by: 'item', only: true },
      madeBy: 'agent',
    });
    const patch = (change: Record<string, unknown>) =>
      request(app).patch(`/subscriptions/${entry.id}`).set('x-user', OWNER).send(change);

    for (const group of [{ by: 'item' }, { by: 'event', only: false }, null]) {
      const refused = await patch({ group });
      expect(refused.status).toBe(400);
    }
    const edited = await patch({ prompt: 'Fix it', group: { by: 'item', only: true } });
    expect(edited.body).toMatchObject({ prompt: 'Fix it', group: { by: 'item', only: true } });
  });
});

describe('deleting a subscription that chats follow items under', () => {
  const made = async (madeBy?: 'agent') =>
    subscriptions.create(OWNER, {
      agentId: AGENT,
      connection: (await bind()).toString(),
      events: ['github.pull_request.closed'],
      target: 'new',
      prompt: 'Go on',
      actors: 'any',
      bots: false,
      enabled: true,
      watch: true,
      ...(madeBy && { madeBy }),
    });

  it('ends what an agent followed, and leaves the watches of any other', async () => {
    const end = jest.fn(async () => undefined);
    const server = build(undefined, undefined, { watches: { end } });
    const own = await made();
    expect((await request(server).delete(`/subscriptions/${own.id}`)).status).toBe(204);
    expect(end).not.toHaveBeenCalled();
    const agents = await made('agent');
    expect((await request(server).delete(`/subscriptions/${agents.id}`)).status).toBe(204);
    expect(end).toHaveBeenCalledWith(agents.id, OWNER);
  });

  it('is still deleted when they cannot be cleared', async () => {
    const end = jest.fn(async () => Promise.reject(new Error('down')));
    const server = build(undefined, undefined, { watches: { end } });
    const agents = await made('agent');
    expect((await request(server).delete(`/subscriptions/${agents.id}`)).status).toBe(204);
    expect(await stored()).toBe(0);
  });
});

describe("a subscription's filters and its connection's provider", () => {
  it('keeps a filter its provider names, and refuses one it never names', async () => {
    const github = await bind();
    expect(
      (await create(github, { filters: { repositories: ['acme/widgets'], labels: ['ready'] } }))
        .status,
    ).toBe(201);
    const teams = await create(github, { filters: { teams: ['ENG'] } });
    expect(teams.status).toBe(400);
    expect(teams.body).toEqual({ code: 'subscription_invalid' });

    const linear = await bindLinear();
    const issues = { events: ['linear.issue.create'] };
    const made = await create(linear, { ...issues, filters: { teams: ['ENG'], states: ['Todo'] } });
    expect(made.status).toBe(201);
    const repositories = await create(linear, { ...issues, filters: { repositories: ['a/b'] } });
    expect(repositories.status).toBe(400);
    expect(await stored()).toBe(2);

    const edited = await request(app)
      .patch(`/subscriptions/${made.body.id}`)
      .send({ filters: { branches: ['main'] } });
    expect(edited.status).toBe(400);
    expect(edited.body).toEqual({ code: 'subscription_invalid' });
  });

  it("creates what the dialog sends for a Linear connection, as the connection's shape allows", async () => {
    const linear = await bindLinear();
    const listed = await request(app).get('/connections');
    const { shape } = listed.body.connections.find(
      (choice: { id: string }) => choice.id === linear,
    );
    expect(shape).toEqual(SUBSCRIPTION_SHAPES.linear);
    // The dialog's request for a new subscription on this connection: write access where the
    // shape accepts it (it does now that Linear is asked), no bots, no window, no watch, and
    // the filter fields the shape renders.
    const res = await create(linear, {
      events: ['linear.issue.create'],
      actors: shape.actors.includes('write') ? 'write' : shape.actors[0],
      bots: false,
      watch: false,
      filters: { teams: ['ENG'], states: ['In Review'] },
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      actors: 'write',
      filters: { teams: ['ENG'], states: ['In Review'] },
    });
  });

  it("starts a Linear subscription made without a rule on the deployment's, which Linear can decide", async () => {
    const res = await create(await bindLinear(), { events: ['linear.issue.create'] });
    expect(res.status).toBe(201);
    expect(res.body.actors).toBe('write');
  });

  it('refuses a Linear subscription a rule Linear cannot decide, a window or following', async () => {
    const linear = await bindLinear();
    for (const overrides of [{ actors: 'linked' }, { window: { ms: 5000 } }, { watch: true }]) {
      const res = await create(linear, { events: ['linear.issue.create'], ...overrides });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ code: 'subscription_invalid' });
    }
    expect(await stored()).toBe(0);
  });

  it('refuses a Linear connection a GitHub event, and a GitHub connection a Linear one', async () => {
    expect((await create(await bindLinear())).status).toBe(400);
    expect((await create(await bind(), { events: ['linear.issue.create'] })).status).toBe(400);
  });
});

describe('placeholders in the instructions', () => {
  it('says beside the list that it fills placeholders in', async () => {
    const res = await request(app).get('/subscriptions');
    expect(res.body.placeholders).toBe(true);
  });

  it("keeps safe fields and unknown names, and refuses a text field on the provider's terms", async () => {
    const github = await bind();
    const safe = await create(github, { prompt: 'Look at {{repo}}#{{number}} by {{actor}}.' });
    expect(safe.status).toBe(201);
    expect(safe.body.prompt).toBe('Look at {{repo}}#{{number}} by {{actor}}.');
    expect((await create(github, { prompt: 'Keep {{ nonsense }} as written.' })).status).toBe(201);
    for (const prompt of ['Title: {{title}}', 'Said: {{ body }}', '{{labels}}']) {
      const res = await create(github, { prompt });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ code: 'subscription_placeholder' });
    }
    // A Linear member's name is text people choose, unlike a GitHub login.
    const linear = await bindLinear();
    const named = await create(linear, { events: ['linear.issue.create'], prompt: '{{actor}}' });
    expect(named.status).toBe(400);
    expect(named.body).toEqual({ code: 'subscription_placeholder' });
    expect(await stored()).toBe(2);
  });

  it('refuses an edit that places a text field, reading the connection once per edit', async () => {
    const made = await create(await bind());
    const get = jest.spyOn(connections, 'get');
    const plain = await request(app)
      .patch(`/subscriptions/${made.body.id}`)
      .send({ prompt: 'Just look at it.' });
    expect(plain.status).toBe(200);
    // Every edit but turning it off reads the connection once, to check it is still shared;
    // the placeholder check reuses that read.
    expect(get).toHaveBeenCalledTimes(1);

    const refused = await request(app)
      .patch(`/subscriptions/${made.body.id}`)
      .send({ prompt: 'Title: {{title}}' });
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({ code: 'subscription_placeholder' });
    expect(get).toHaveBeenCalledTimes(2);

    const placed = await request(app)
      .patch(`/subscriptions/${made.body.id}`)
      .send({ prompt: 'Look at {{repo}}.' });
    expect(placed.status).toBe(200);
    expect(placed.body.prompt).toBe('Look at {{repo}}.');
    expect(get).toHaveBeenCalledTimes(3);
    const off = await request(app).patch(`/subscriptions/${made.body.id}`).send({ enabled: false });
    expect(off.status).toBe(200);
    expect(get).toHaveBeenCalledTimes(3);
    get.mockRestore();
  });
});

describe("a subscription's conditions", () => {
  const REVIEW = 'github.pull_request_review.submitted';
  const CHECKS = 'github.check_suite.completed';
  const labelled = {
    match: 'all',
    rules: [{ field: 'labels', op: 'contains', value: 'needs-agent' }],
  };
  const failing = {
    match: 'any',
    rules: [{ field: 'check.conclusion', op: 'is', value: 'failure' }],
  };

  it('refuses a condition if the events changed while the edit was being validated', async () => {
    const made = await create(await bind(), { events: [CHECKS] });
    const edit = (patch: object) =>
      request(app).patch(`/subscriptions/${made.body.id}`).send(patch);
    const get = subscriptions.get.bind(subscriptions);
    const pending = jest.spyOn(subscriptions, 'get');
    const interleave = (patch: object) =>
      pending.mockImplementationOnce(async (...args) => {
        const row = await get(...args);
        await edit(patch).expect(200);
        return row;
      });
    try {
      interleave({ events: [REVIEW] });
      const stale = await edit({ when: failing });
      expect(stale.status).toBe(409);
      expect(stale.body).toEqual({ code: 'subscription_conflict' });

      interleave({ events: [CHECKS] });
      await edit({ prompt: 'Check the review.' }).expect(200);
      interleave({ when: failing });
      await edit({ events: [REVIEW] }).expect(409);
    } finally {
      pending.mockRestore();
    }
  });

  it('refuses a filters edit if the stored filters changed while it was checked', async () => {
    const made = await create(await bind(), {
      filters: { repositories: ['acme/widgets'], labels: ['ready'] },
    });
    const edit = (patch: object) =>
      request(app).patch(`/subscriptions/${made.body.id}`).send(patch);
    const get = subscriptions.get.bind(subscriptions);
    const pending = jest.spyOn(subscriptions, 'get');
    pending.mockImplementationOnce(async (...args) => {
      const row = await get(...args);
      await edit({ filters: { repositories: ['acme/widgets'], labels: ['review'] } }).expect(200);
      return row;
    });
    try {
      const stale = await edit({
        filters: { repositories: ['acme/widgets'], labels: ['needs-agent'] },
      });
      expect(stale.status).toBe(409);
      expect(stale.body).toEqual({ code: 'subscription_conflict' });
    } finally {
      pending.mockRestore();
    }
  });

  it('stores conditions on fields the events carry, and returns them', async () => {
    const connection = await bind();
    const res = await create(connection, { when: labelled });
    expect(res.status).toBe(201);
    expect(res.body.when).toEqual(labelled);
    const listed = await request(app).get('/subscriptions').set('x-user', OWNER);
    expect(listed.body.subscriptions[0].when).toEqual(labelled);
    expect(listed.body.rules).toBe(20);
  });

  it('refuses a rule on a field none of its events carries', async () => {
    const connection = await bind();
    expect((await create(connection, { when: failing })).status).toBe(400);
    const both = await create(connection, { events: [REVIEW, CHECKS], when: failing });
    expect(both.status).toBe(201);
    expect(await stored()).toBe(1);
  });

  it('refuses more rules than the deployment allows, and says how many it does', async () => {
    app = build(1);
    const connection = await bind();
    const two = { match: 'all', rules: [...labelled.rules, ...labelled.rules] };
    expect((await create(connection, { when: two })).status).toBe(400);
    expect((await create(connection, { when: labelled })).status).toBe(201);
    const listed = await request(app).get('/subscriptions').set('x-user', OWNER);
    expect(listed.body.rules).toBe(1);
  });

  it('holds an edit of either the events or the conditions to the other as it will stand', async () => {
    const connection = await bind();
    const created = await create(connection, { events: [REVIEW, CHECKS], when: failing });
    const id = created.body.id;
    const edit = (patch: Record<string, unknown>) =>
      request(app).patch(`/subscriptions/${id}`).set('x-user', OWNER).send(patch);
    expect((await edit({ events: [REVIEW] })).status).toBe(400);
    expect((await edit({ events: [REVIEW], when: labelled })).status).toBe(200);
    expect((await edit({ when: failing })).status).toBe(400);
    const cleared = await edit({ when: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body).not.toHaveProperty('when');
  });
});

describe('a request with no user', () => {
  it('reads nothing and answers as if there were nothing', async () => {
    const res = await request(app).get('/subscriptions').set('x-anonymous', '1');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'subscription_not_found' });
  });

  it('refuses a list filter that is not one agent id', async () => {
    for (const query of ['agentId=', 'agentId=a&agentId=b']) {
      const res = await request(app).get(`/subscriptions?${query}`);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ code: 'subscription_invalid' });
    }
  });
});

describe('the connections an owner can pick', () => {
  it("lists the caller's tenant's, with nothing of the install beyond its account", async () => {
    const mine = await bind('tenant-a', '1');
    await bind('tenant-b', '2');
    const res = await request(app).get('/connections').set('x-tenant', 'tenant-a');
    expect(res.body).toEqual({
      connections: [
        {
          id: mine,
          provider: 'github',
          account: 'acme',
          status: 'active',
          shape: SUBSCRIPTION_SHAPES.github,
        },
      ],
    });
  });

  it('says for each connection what a subscription on it may set', async () => {
    await tenantStorage.run({ tenantId: 'tenant_shape' }, () =>
      connections.source({
        name: 'Billing alerts',
        secret: `whsec_${'A'.repeat(43)}=`,
        createdBy: OWNER,
      }),
    );
    const res = await request(app).get('/connections').set('x-tenant', 'tenant_shape');
    expect(res.body.connections).toEqual([
      expect.objectContaining({
        provider: 'webhook',
        shape: {
          filters: ['types'],
          groups: ['event', 'single'],
          actors: ['any'],
          bots: false,
          window: false,
          codeWorkspaces: true,
          watch: false,
          conditions: true,
          reply: false,
        },
      }),
    ]);
  });
});

describe('a subscription to a webhook source', () => {
  const TENANT = 'tenant_hooks';
  const RECEIVED = 'webhook.received';

  /** A source of the caller's tenant: a connection with its own secret, made by its manager. */
  const source = () =>
    tenantStorage.run({ tenantId: TENANT }, () =>
      connections.source({
        name: 'Billing alerts',
        secret: `whsec_${'A'.repeat(43)}=`,
        createdBy: OWNER,
      }),
    );

  const post = (connection: string, overrides: Record<string, unknown> = {}) =>
    request(app)
      .post('/subscriptions')
      .set('x-tenant', TENANT)
      .send(body(connection, { events: [RECEIVED], ...overrides }));

  const patch = (id: string, change: Record<string, unknown>) =>
    request(app).patch(`/subscriptions/${id}`).set('x-tenant', TENANT).send(change);

  it("listens for the one event a source sends, narrowed by the sender's types, letting anyone in", async () => {
    const { id } = await source();
    const res = await post(id, { filters: { types: ['invoice.*'] } });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      connection: id,
      events: [RECEIVED],
      filters: { types: ['invoice.*'] },
      // Holding the source's secret is the trust: the deployment's own rule does not apply.
      actors: 'any',
      bots: false,
      watch: false,
      // Each delivery is its own event, about no item: one conversation for each.
      group: { by: 'event' },
    });
    expect(res.body).not.toHaveProperty('window');
  });

  it('cannot be limited to chats that follow, and one saved so can still be edited', async () => {
    const { id } = await source();
    const only = { group: { by: 'single', only: true } };
    const refused = await post(id, only);
    expect([refused.status, refused.body]).toEqual([400, { code: 'subscription_only' }]);
    expect(await stored()).toBe(0);

    const made = await post(id, { group: { by: 'single' } });
    expect((await patch(made.body.id, only)).body).toEqual({ code: 'subscription_only' });

    await mongoose.models.AgentEventSubscription.updateOne({ id: made.body.id }, { $set: only });
    const kept = await patch(made.body.id, { group: { by: 'event', only: true } });
    expect(kept.status).toBe(200);
    const freed = await patch(made.body.id, { group: { by: 'event' } });
    expect(freed.body.group).toEqual({ by: 'event' });
  });

  it("holds a source's events to conditions on the sender's type, and on nothing from the body", async () => {
    const { id } = await source();
    const typed = { match: 'all', rules: [{ field: 'type', op: 'like', value: 'invoice.*' }] };
    const res = await post(id, { when: typed });
    expect(res.status).toBe(201);
    expect(res.body.when).toEqual(typed);
    const titled = { match: 'all', rules: [{ field: 'title', op: 'contains', value: 'x' }] };
    expect((await post(id, { when: titled })).status).toBe(400);
  });

  it('creates what an editor sends when it offers only what the source says it may set', async () => {
    const { id } = await source();
    const listed = await request(app).get('/connections').set('x-tenant', TENANT);
    const { shape } = listed.body.connections.find((choice: { id: string }) => choice.id === id);
    // The dialog's request for a new subscription on this connection, as its shape allows.
    const res = await post(id, {
      actors: shape.actors[0],
      bots: false,
      watch: false,
      filters: { types: ['invoice.*'] },
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ actors: 'any', filters: { types: ['invoice.*'] } });
  });

  it("refuses what a source's events cannot use, and stores nothing", async () => {
    const { id } = await source();
    for (const overrides of [
      { events: ['github.pull_request_review.submitted'] },
      { events: [RECEIVED, 'github.pull_request.closed'] },
      { filters: { repositories: ['acme/widgets'] } },
      { filters: { types: ['invoice.paid'], labels: ['bug'] } },
      { watch: true },
      { window: { ms: 5000 } },
      { window: { ms: 0 } },
      { actors: 'write' },
      { actors: 'linked' },
      { bots: true },
      // A delivery is about no item and in no repository, so neither can group it.
      { group: { by: 'item' } },
      { group: { by: 'repository' } },
      // A delivery came from no item, so there is nowhere to post an answer back.
      { after: [{ kind: 'reply' }] },
    ]) {
      const res = await post(id, overrides);
      expect({ overrides, status: res.status, body: res.body }).toEqual({
        overrides,
        status: 400,
        body: { code: 'subscription_invalid' },
      });
    }
    expect(await stored()).toBe(0);
    expect((await post(id, { actors: 'any' })).status).toBe(201);
  });

  it("refuses an edit a source's events cannot use, and keeps what was stored", async () => {
    const { id } = await source();
    const created = await post(id);
    for (const change of [
      { watch: true },
      { window: { ms: 1000 } },
      { actors: 'write' },
      { bots: true },
      { filters: { branches: ['main'] } },
    ]) {
      expect((await patch(created.body.id, change)).body).toEqual({ code: 'subscription_invalid' });
    }
    const narrowed = await patch(created.body.id, { filters: { types: ['invoice.paid'] } });
    expect(narrowed.status).toBe(200);
    expect(narrowed.body).toMatchObject({ filters: { types: ['invoice.paid'] }, actors: 'any' });
    expect((await patch(created.body.id, { filters: null, window: null })).status).toBe(200);
  });

  it("refuses a sender's types on a repository host's subscription", async () => {
    const connection = await bind();
    expect((await create(connection, { filters: { types: ['invoice.paid'] } })).status).toBe(400);
    const made = await create(connection);
    const edited = await request(app)
      .patch(`/subscriptions/${made.body.id}`)
      .send({ filters: { types: ['invoice.paid'] } });
    expect(edited.body).toEqual({ code: 'subscription_invalid' });
    expect(await stored()).toBe(1);
  });
});

describe('a connection that is not shared with the owner', () => {
  /** Shared with the owner alone: anyone else is refused it. */
  const sharedWithOwner = () =>
    usable.mockImplementation(async (_connection, user) => user.id === OWNER);

  it('cannot be subscribed to, and reads as missing so its existence is not given away', async () => {
    const id = await bind();
    sharedWithOwner();
    const res = await create(id, {}, OTHER);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'connection_not_found' });
    expect(await stored()).toBe(0);
    expect(usable).toHaveBeenCalledWith(
      expect.objectContaining({ id, resourceId: expect.any(String) }),
      expect.objectContaining({ id: OTHER }),
    );
  });

  it('is left out of the connections the caller can pick', async () => {
    await bind(undefined, '1');
    sharedWithOwner();
    const theirs = await request(app).get('/connections').set('x-user', OTHER);
    expect(theirs.body).toEqual({ connections: [] });
    const mine = await request(app).get('/connections').set('x-user', OWNER);
    expect(mine.body.connections).toHaveLength(1);
  });

  it('refuses an edit once the share is taken back, but still lets the owner turn it off', async () => {
    const made = (await create(await bind())).body as Subscription;
    usable.mockResolvedValue(false);
    const prompt = await request(app)
      .patch(`/subscriptions/${made.id}`)
      .send({ prompt: 'Something else.' });
    expect(prompt.status).toBe(404);
    expect(prompt.body).toEqual({ code: 'connection_not_found' });
    const on = await request(app).patch(`/subscriptions/${made.id}`).send({ enabled: true });
    expect(on.status).toBe(404);
    const off = await request(app).patch(`/subscriptions/${made.id}`).send({ enabled: false });
    expect(off.status).toBe(200);
    expect(off.body.enabled).toBe(false);
  });
});

describe('a subscription on a GitHub token connection', () => {
  const token = async () =>
    (
      await connections.token({
        account: { id: '42', name: 'octocat' },
        token: 'github_pat_example',
        secret: 'token-connection-hook-secret',
        createdBy: OWNER,
      })
    ).id;
  const upkeep = (answer: Awaited<ReturnType<TokenUpkeep['check']>>) => ({
    check: jest.fn(async () => answer),
    changed: jest.fn(async () => undefined),
  });

  it("offers no reply back, and refuses one: nothing is posted in a token's name", async () => {
    const connection = await token();
    const app = build(undefined, upkeep('ok'));
    const listed = await request(app).get('/connections');
    expect(listed.body.connections).toEqual([
      expect.objectContaining({
        id: connection,
        kind: 'github_token',
        shape: { ...SUBSCRIPTION_SHAPES.github, reply: false },
      }),
    ]);
    const res = await request(app)
      .post('/subscriptions')
      .send(
        body(connection, {
          filters: { repositories: ['octo/widgets'] },
          after: [{ kind: 'reply' }],
        }),
      );
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: 'subscription_invalid' });
  });

  it.each([true, false])(
    'replaces only a removed connection and preserves enabled=%s',
    async (enabled) => {
      const app = build(undefined, upkeep('ok'));
      const original = await token();
      const replacement = await token();
      const made = await request(app)
        .post('/subscriptions')
        .send(body(original, { enabled, filters: { repositories: ['octo/widgets'] } }));
      const path = '/subscriptions/' + made.body.id;
      const patch = { replacement, expectedRevision: made.body.revision };
      expect((await request(app).patch(path).send(patch)).status).toBe(400);
      await connections.withdraw(original);
      const list = await request(app).get('/subscriptions');
      expect(list.body.subscriptions[0]).toMatchObject({ connectionRemoved: true });
      const saved = await request(app).patch(path).send(patch);
      expect(saved.body).toMatchObject({ connection: replacement, enabled });
      expect((await request(app).patch(path).send(patch)).status).toBe(409);
    },
  );

  it('can turn following from chat back on after the last watch expires', async () => {
    const app = build(undefined, upkeep('repositories'));
    const entry = await subscriptions.create(OWNER, {
      agentId: AGENT,
      connection: await token(),
      events: ['github.pull_request.closed'],
      target: 'new',
      prompt: 'Go on',
      actors: 'write',
      bots: false,
      enabled: true,
      watch: true,
      group: { by: 'item', only: true },
      madeBy: 'agent',
    });
    const path = `/subscriptions/${entry.id}`;
    await request(app).patch(path).send({ enabled: false }).expect(200);
    const resumed = await request(app).patch(path).send({ enabled: true }).expect(200);
    expect(resumed.body).toMatchObject({ enabled: true, group: { only: true } });
  });

  it('finishes moving a followed pull request after an interrupted replacement', async () => {
    const app = build(undefined, upkeep('ok'));
    const original = await token();
    const replacement = await token();
    const made = await request(app)
      .post('/subscriptions')
      .send(body(original, { filters: { repositories: ['octo/widgets'] } }));
    const subscription = made.body.id;
    await connections.withdraw(original);
    // Restart after the subscription write but before its watches moved.
    await mongoose.models.AgentEventWatch.collection.insertOne({
      id: subscription,
      subscription,
      user: new mongoose.Types.ObjectId(OWNER),
      connection: original,
      label: 'octo/widgets#7',
      expiresAt: new Date(Date.now() + 60_000),
    });
    await mongoose.models.AgentEventSubscription.updateOne(
      { id: subscription },
      { $set: { connection: replacement, previousConnection: original }, $inc: { revision: 1 } },
    );
    const list = await request(app).get('/subscriptions');
    expect(list.body.subscriptions[0].connection).toBe(replacement);
    expect(await mongoose.models.AgentEventWatch.findOne({ subscription })).toMatchObject({
      connection: replacement,
    });
  });

  it('is saved only where its token may make its webhooks, and makes them at once', async () => {
    const connection = await token();
    const ok = upkeep('ok');
    const res = await request(build(undefined, ok))
      .post('/subscriptions')
      .send(body(connection, { filters: { repositories: ['octo/widgets'] } }));
    expect(res.status).toBe(201);
    expect(ok.check).toHaveBeenCalledWith(
      expect.objectContaining({ id: connection, kind: 'github_token' }),
      { repositories: ['octo/widgets'] },
    );
    expect(ok.changed).toHaveBeenCalledWith(connection);
    // Removing it brings the webhooks in line again.
    const removed = await request(build(undefined, ok)).delete(`/subscriptions/${res.body.id}`);
    expect(removed.status).toBe(204);
    expect(ok.changed).toHaveBeenCalledTimes(2);
  });

  it('refuses one naming no repository, one the token may not hook, and when GitHub is down', async () => {
    const connection = await token();
    const before = await stored();
    const forbidden = {
      code: 'forbidden' as const,
      detail: { target: 'octo/widgets', need: 'repository_hooks' as const },
    };
    for (const [answer, status, sent] of [
      ['repositories', 400, { code: 'subscription_repositories' }],
      // Where and what the token lacks go with the code, as names the client words itself.
      [forbidden, 403, { code: 'subscription_hooks', detail: forbidden.detail }],
      ['private_access', 403, { code: 'subscription_token_access' }],
      ['unavailable', 503, { code: 'connection_unavailable' }],
      // The token connection is no longer held: not a refusal of the token.
      ['connection', 404, { code: 'connection_not_found' }],
    ] as const) {
      const refused = upkeep(answer);
      const res = await request(build(undefined, refused))
        .post('/subscriptions')
        .send(body(connection));
      expect(res.status).toBe(status);
      expect(res.body).toEqual(sent);
      expect(refused.changed).not.toHaveBeenCalled();
    }
    expect(await stored()).toBe(before);
  });

  it('fails a save whose change of webhooks could not be recorded', async () => {
    const connection = await token();
    const failing = upkeep('ok');
    failing.changed.mockRejectedValueOnce(new Error('store down'));
    const res = await request(build(undefined, failing))
      .post('/subscriptions')
      .send(body(connection, { filters: { repositories: ['octo/widgets'] } }));
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ code: 'subscription_unavailable' });
  });

  it('asks nothing of an install of the app', async () => {
    const connection = await bind();
    const never = upkeep('unavailable');
    const res = await request(build(undefined, never))
      .post('/subscriptions')
      .send(body(connection, { filters: { repositories: ['acme/widgets'] } }));
    expect(res.status).toBe(201);
    expect(never.check).not.toHaveBeenCalled();
    expect(never.changed).not.toHaveBeenCalled();
  });
});

describe('repository requirements on GitHub triggers', () => {
  it('requires repositories on new GitHub triggers and refuses updates that drop them, without affecting Linear or webhooks', async () => {
    const github = await bind();
    for (const overrides of [{ filters: undefined }, { filters: { branches: ['main'] } }]) {
      const res = await create(github, overrides);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ code: 'subscription_repositories' });
    }
    expect(await stored()).toBe(0);

    const created = await create(github, { filters: { repositories: ['acme/widgets'] } });
    expect(created.status).toBe(201);
    const path = `/subscriptions/${created.body.id}`;

    for (const patch of [{ filters: null }, { filters: {} }, { filters: { branches: ['main'] } }]) {
      const res = await request(app).patch(path).send(patch);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ code: 'subscription_repositories' });
    }
    expect((await subscriptions.get(created.body.id, OWNER))?.filters).toEqual({
      repositories: ['acme/widgets'],
    });

    const narrowed = await request(app)
      .patch(path)
      .send({ filters: { repositories: ['acme/widgets'], branches: ['main'] } });
    expect(narrowed.status).toBe(200);
    expect(narrowed.body.filters).toEqual({
      repositories: ['acme/widgets'],
      branches: ['main'],
    });

    const promptOnly = await request(app).patch(path).send({ prompt: 'Updated prompt.' });
    expect(promptOnly.status).toBe(200);
    expect(promptOnly.body.filters).toEqual({
      repositories: ['acme/widgets'],
      branches: ['main'],
    });

    const linear = await bindLinear();
    const linearSub = await create(linear, {
      events: ['linear.issue.create'],
      filters: { teams: ['ENG'] },
    });
    expect(linearSub.status).toBe(201);
    expect(
      (await request(app).patch(`/subscriptions/${linearSub.body.id}`).send({ filters: null }))
        .status,
    ).toBe(200);

    const source = await connections.source({
      name: 'CI',
      secret: `whsec_${'A'.repeat(43)}=`,
      createdBy: OWNER,
    });
    const hookSub = await create(source.id, { events: ['webhook.received'] });
    expect(hookSub.status).toBe(201);
    expect(
      (await request(app).patch(`/subscriptions/${hookSub.body.id}`).send({ filters: null }))
        .status,
    ).toBe(200);
  });

  it('keeps saved GitHub triggers without repositories and agent follow entries editable', async () => {
    const github = await bind();
    const legacy = await subscriptions.create(OWNER, {
      connection: github,
      agentId: AGENT,
      events: ['github.pull_request_review.submitted'],
      target: 'new',
      prompt: 'Review changes.',
      actors: 'write',
      bots: false,
      enabled: true,
    });
    const legacyPath = `/subscriptions/${legacy.id}`;
    expect((await request(app).patch(legacyPath).send({ prompt: 'New prompt.' })).status).toBe(200);
    expect(
      (
        await request(app)
          .patch(legacyPath)
          .send({ events: ['github.issues.opened'] })
      ).status,
    ).toBe(200);
    expect((await request(app).patch(legacyPath).send({ enabled: false })).status).toBe(200);
    expect((await request(app).patch(legacyPath).send({ enabled: true })).status).toBe(200);
    const branchOnly = await request(app)
      .patch(legacyPath)
      .send({ filters: { branches: ['main'] } });
    expect(branchOnly.status).toBe(200);
    expect(branchOnly.body.filters).toEqual({ branches: ['main'] });
    expect((await request(app).patch(legacyPath).send({ filters: null })).status).toBe(200);

    // Once repositories are stored on it, a later update cannot drop them.
    const added = await request(app)
      .patch(legacyPath)
      .send({ filters: { repositories: ['acme/*'] } });
    expect(added.status).toBe(200);
    const dropped = await request(app).patch(legacyPath).send({ filters: null });
    expect(dropped.status).toBe(400);
    expect(dropped.body).toEqual({ code: 'subscription_repositories' });

    const follow = await subscriptions.create(OWNER, {
      connection: github,
      agentId: AGENT,
      events: ['github.pull_request.closed'],
      target: 'new',
      prompt: 'Follow up.',
      actors: 'write',
      bots: false,
      enabled: true,
      watch: true,
      group: { by: 'item', only: true },
      madeBy: 'agent',
    });
    const followPath = `/subscriptions/${follow.id}`;
    expect((await request(app).patch(followPath).send({ prompt: 'Updated follow.' })).status).toBe(
      200,
    );
    expect(
      (
        await request(app)
          .patch(followPath)
          .send({ filters: { labels: ['bug'] } })
      ).status,
    ).toBe(200);
    expect((await request(app).patch(followPath).send({ filters: null })).status).toBe(200);
  });
});
