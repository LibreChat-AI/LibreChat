import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ConnectionError } from 'librechat-data-provider';
import { tenantStorage, createConnections } from '@librechat/data-schemas';
import type { Connections, IUser } from '@librechat/data-schemas';
import type { NextFunction, Request, Response } from 'express';
import type { RecordAuditEntry } from '~/admin/audit';
import type { EventsConfigSource } from './settings';
import { createSourceHandlers } from './sources';

// A webhook source's secret is encrypted with a key the store reads when it loads.
jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY = process.env.CREDS_KEY || 'c'.repeat(64);
  return jest.requireActual('@librechat/data-schemas');
});

const DB_SETUP_TIMEOUT_MS = 60_000;
const MANAGER = new mongoose.Types.ObjectId().toString();
const TENANT = 'tenant_sources';
const OTHER_TENANT = 'tenant_elsewhere';
const SECRET = /^whsec_[A-Za-z0-9+/]+=*$/;
const ORIGIN = 'https://chat.example.com/librechat';

let server: MongoMemoryServer;
let connections: Connections;
let audit: jest.Mock<ReturnType<RecordAuditEntry>, Parameters<RecordAuditEntry>>;
let config: EventsConfigSource | null;
let failClosed: boolean;
let app: express.Express;

const on = (maxSources?: number): EventsConfigSource => ({
  endpoints: {
    agents: {
      events: { enabled: true, ...(maxSources != null && { webhook: { maxSources } }) },
    },
  },
});

/** Each request acts as the manager in the tenant its header names, as the app scopes it. */
function build(): express.Express {
  const handlers = createSourceHandlers({
    connections,
    getAppConfig: async () => config,
    env: { DOMAIN_SERVER: `${ORIGIN}/` },
    fetch: jest.fn(),
    recordAuditEntry: audit,
    auditFailClosed: failClosed,
  });
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const tenantId = req.header('x-tenant') ?? TENANT;
    if (!req.header('x-anonymous')) {
      (req as Request & { user: Partial<IUser> }).user = {
        id: MANAGER,
        role: 'ADMIN',
        tenantId,
      };
    }
    tenantStorage.run({ tenantId }, next);
  });
  const as = (handler: unknown) => handler as express.RequestHandler;
  app.get('/sources', as(handlers.list));
  app.post('/sources', as(handlers.create));
  app.post('/sources/:id/rotate', as(handlers.rotate));
  app.post('/sources/:id/retire', as(handlers.retire));
  app.delete('/sources/:id', as(handlers.remove));
  return app;
}

const add = (name = 'Billing alerts', tenant = TENANT) =>
  request(app).post('/sources').set('x-tenant', tenant).send({ name });

describe('the kinds a deployment allows', () => {
  it('refuses a new webhook source where the deployment does not list the kind', async () => {
    config = {
      endpoints: {
        agents: { events: { enabled: true, connections: { kinds: ['github_app'] } } },
      },
    };
    const res = await add();
    expect(res.status).toBe(403);
    expect(res.body.code).toBe(ConnectionError.kind);
  });
});

/** Every audit entry written, as one string, to search for what must never be in one. */
const audited = () => JSON.stringify(audit.mock.calls);

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  connections = createConnections(mongoose);
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  await mongoose.models.AgentEventConnection?.deleteMany({});
  audit = jest.fn().mockResolvedValue(undefined);
  config = on();
  failClosed = false;
  app = build();
});

describe('adding a source', () => {
  it('answers with its address and its secret, once, and lists it after with neither secret', async () => {
    const res = await add();

    expect(res.status).toBe(201);
    expect(res.body.secret).toMatch(SECRET);
    expect(res.body.source).toEqual({
      id: expect.stringMatching(/^conn_/),
      name: 'Billing alerts',
      status: 'active',
      url: `${ORIGIN}/api/agents/events/in/webhook/${res.body.source.id}`,
      rotating: false,
      createdBy: MANAGER,
    });
    const listed = await request(app).get('/sources').set('x-tenant', TENANT);
    expect(listed.body).toEqual({ sources: [res.body.source], configured: true, limit: 50 });
    expect(JSON.stringify(listed.body)).not.toContain(res.body.secret);
  });

  it('stores the secret it handed back, so a delivery signed with it is admitted', async () => {
    const res = await add();
    const held = await connections.secrets(res.body.source.id);
    expect(held?.secrets).toEqual([res.body.secret]);
  });

  it('writes the audit trail with no secret in it', async () => {
    const res = await add();
    expect(audit.mock.calls.map(([entry]) => [entry.action, entry.outcome])).toEqual([
      ['event_source.created', 'pending'],
      ['event_source.created', 'success'],
    ]);
    expect(audited()).not.toContain(res.body.secret);
  });

  it('refuses a name that is not one, and adds nothing', async () => {
    for (const name of ['', ' ', 'x'.repeat(500), 42]) {
      const res = await request(app).post('/sources').set('x-tenant', TENANT).send({ name });
      expect([res.status, res.body.code]).toEqual([400, ConnectionError.invalid]);
    }
    expect(await tenantStorage.run({ tenantId: TENANT }, () => connections.sources())).toEqual([]);
  });

  it('refuses while events are off, and adds nothing', async () => {
    config = null;
    app = build();
    const res = await add();
    expect([res.status, res.body.code]).toEqual([409, ConnectionError.unconfigured]);
    const listed = await request(app).get('/sources').set('x-tenant', TENANT);
    expect(listed.body).toEqual({ sources: [], configured: false });
  });

  it("holds the tenant to the deployment's limit, even when adds race", async () => {
    config = on(2);
    app = build();
    const results = await Promise.all([1, 2, 3, 4, 5].map((n) => add(`Source ${n}`)));

    expect(results.filter((res) => res.status === 201)).toHaveLength(2);
    const refused = results.filter((res) => res.status === 409);
    expect(refused).toHaveLength(3);
    expect(refused.every((res) => res.body.code === ConnectionError.limit)).toBe(true);
    expect((await add('Elsewhere', OTHER_TENANT)).status).toBe(201);
  });

  it('adds nothing when a fail-closed audit cannot be written', async () => {
    failClosed = true;
    audit.mockRejectedValue(new Error('audit store down'));
    app = build();
    const res = await add();
    expect([res.status, res.body.code]).toEqual([500, ConnectionError.audit]);
    expect(res.body).not.toHaveProperty('secret');
    expect(await tenantStorage.run({ tenantId: TENANT }, () => connections.sources())).toEqual([]);
  });
});

describe('rotating and retiring', () => {
  it('hands back a second secret once, accepts both until the older is retired', async () => {
    const created = await add();
    const id = created.body.source.id;

    const rotated = await request(app).post(`/sources/${id}/rotate`).set('x-tenant', TENANT);
    expect(rotated.status).toBe(200);
    expect(rotated.body.secret).toMatch(SECRET);
    expect(rotated.body.secret).not.toBe(created.body.secret);
    expect(rotated.body.source.rotating).toBe(true);
    expect((await connections.secrets(id))?.secrets).toEqual([
      created.body.secret,
      rotated.body.secret,
    ]);

    const again = await request(app).post(`/sources/${id}/rotate`).set('x-tenant', TENANT);
    expect([again.status, again.body.code]).toEqual([409, ConnectionError.rotating]);

    const retired = await request(app).post(`/sources/${id}/retire`).set('x-tenant', TENANT);
    expect(retired.status).toBe(200);
    expect(retired.body).toMatchObject({ id, rotating: false });
    expect(retired.body).not.toHaveProperty('secret');
    expect((await connections.secrets(id))?.secrets).toEqual([rotated.body.secret]);
    expect(audited()).not.toContain(rotated.body.secret);
  });

  it('does not retire the only secret', async () => {
    const created = await add();
    const res = await request(app)
      .post(`/sources/${created.body.source.id}/retire`)
      .set('x-tenant', TENANT);
    expect([res.status, res.body.code]).toEqual([409, ConnectionError.single]);
  });
});

describe("another tenant's sources, and connections that are not sources", () => {
  it('cannot be listed, rotated, retired or removed', async () => {
    const created = await add();
    const id = created.body.source.id;
    const listed = await request(app).get('/sources').set('x-tenant', OTHER_TENANT);
    expect(listed.body.sources).toEqual([]);
    for (const res of [
      await request(app).post(`/sources/${id}/rotate`).set('x-tenant', OTHER_TENANT),
      await request(app).post(`/sources/${id}/retire`).set('x-tenant', OTHER_TENANT),
      await request(app).delete(`/sources/${id}`).set('x-tenant', OTHER_TENANT),
    ]) {
      expect([res.status, res.body.code]).toEqual([404, ConnectionError.missing]);
    }
    expect((await connections.secrets(id))?.secrets).toEqual([created.body.secret]);
  });

  it('leaves an install alone, which is not a source', async () => {
    const bound = await tenantStorage.run({ tenantId: TENANT }, () =>
      connections.bind({
        provider: 'github',
        installation: '4242',
        account: { id: '99', name: 'acme' },
        createdBy: MANAGER,
      }),
    );
    if (!bound.ok) throw new Error('expected an install');
    const res = await request(app).delete(`/sources/${bound.value.id}`).set('x-tenant', TENANT);
    expect([res.status, res.body.code]).toEqual([404, ConnectionError.missing]);
    const listed = await request(app).get('/sources').set('x-tenant', TENANT);
    expect(listed.body.sources).toEqual([]);
  });

  it('answers an id that is not one without looking it up', async () => {
    const res = await request(app).delete('/sources/not-an-id').set('x-tenant', TENANT);
    expect([res.status, res.body.code]).toEqual([400, ConnectionError.invalid]);
  });
});

describe('removing a source', () => {
  it("removes it whole, and gives its place to the tenant's next source", async () => {
    config = on(1);
    app = build();
    const created = await add();
    const id = created.body.source.id;
    const res = await request(app).delete(`/sources/${id}`).set('x-tenant', TENANT);
    expect(res.body).toEqual({ id, removed: true });
    expect(await connections.secrets(id)).toBeNull();
    expect((await add('Next')).status).toBe(201);
  });
});

describe('a request nobody signed', () => {
  it('is refused before anything is read', async () => {
    const res = await request(app).get('/sources').set('x-anonymous', '1');
    expect(res.status).toBe(401);
  });
});
