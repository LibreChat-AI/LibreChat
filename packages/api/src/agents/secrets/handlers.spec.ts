import express from 'express';
import mongoose from 'mongoose';
import { createServer } from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import {
  PermissionBits,
  PrincipalModel,
  PrincipalType,
  ResourceType,
} from 'librechat-data-provider';
import type { AgentSecret, AgentSecretsResponse } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { AgentSecretHandler, AgentSecretRequestContext } from './refusal';
import { decryptCredential } from '~/crypto/credentials';
import { createAgentSecretHandlers } from './handlers';
import { createOwnAgentSecretHandlers } from './own';

/** The package reads its key while it loads, so a made-up one has to be there before. */
jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY ??= 'a'.repeat(64);
  process.env.CREDS_IV ??= 'b'.repeat(32);
  return jest.requireActual('@librechat/data-schemas');
});

const AGENT = 'agent_1';
const value = 'made-up-shop-token';
const body = { hosts: ['api.example.com'], uses: { coding: true } };
const recordAuditEntry = jest.fn<Promise<void>, unknown[]>(async () => undefined);

let mongo: MongoMemoryServer;
let server: Server;
let base: string;
let actor: string;
let editor: string;
let open: string[];
let db: ReturnType<typeof createMethods>;
let config: AgentSecretRequestContext['config'];
let beforeSave: (() => Promise<unknown>) | undefined;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  db = createMethods(mongoose);
  const hooked = {
    ...db,
    createAgentSecret: async (...input: Parameters<typeof db.createAgentSecret>) => {
      await beforeSave?.();
      return db.createAgentSecret(...input);
    },
    saveOwnAgentSecret: async (...input: Parameters<typeof db.saveOwnAgentSecret>) => {
      await beforeSave?.();
      return db.saveOwnAgentSecret(...input);
    },
  };
  const editors = createAgentSecretHandlers({ db: hooked, recordAuditEntry });
  const own = createOwnAgentSecretHandlers({
    db: hooked,
    findAccessibleResources: async () =>
      (await db.getAgents({ id: { $in: open } })).map(({ _id }) => _id),
  });
  const app = express();
  app.use(express.json());
  const access: RequestHandler = async (req, _res, next) => {
    const agent = req.params.id ? await db.getAgent({ id: req.params.id }) : null;
    Object.assign(req, {
      config,
      user: { id: actor, _id: actor, name: 'Made-up Editor' },
      resourceAccess: { resourceInfo: agent ?? undefined },
    });
    next();
  };
  /** What `access` adds is on every request by the time a handler runs. */
  const run =
    (handler: AgentSecretHandler): RequestHandler =>
    async (req, res) => {
      await handler(req as AgentSecretRequestContext, res);
    };
  app.get('/mine', access, run(own.listAll));
  app.get('/mine/:id', access, run(own.forAgent));
  app.put('/mine/:id/:name', access, run(own.save));
  app.delete('/mine/:id/:name', access, run(own.remove));
  app.get('/:id/secrets', access, run(editors.list));
  app.post('/:id/secrets', access, run(editors.create));
  app.put('/:id/secrets/:name', access, run(editors.update));
  app.delete('/:id/secrets/:name', access, run(editors.remove));
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await mongo.stop();
});

async function addUser(name: string): Promise<string> {
  const email = `${name.toLowerCase().replace(' ', '.')}@example.test`;
  const user = await mongoose.models.User.create({ name, email, provider: 'local' });
  return String(user._id);
}

const addAgent = (id: string, name: string) =>
  db.createAgent({
    id,
    name,
    provider: 'test',
    model: 'test-model',
    author: new mongoose.Types.ObjectId(),
  });

beforeEach(async () => {
  for (const model of ['User', 'Agent', 'AclEntry', 'AgentSecret', 'OwnAgentSecret']) {
    await mongoose.models[model].deleteMany({});
  }
  await mongoose.models.AgentSecret.syncIndexes();
  recordAuditEntry.mockClear();
  beforeSave = undefined;
  config = undefined;
  editor = await addUser('Mira Example');
  actor = editor;
  open = [AGENT];
  await addAgent(AGENT, 'Shop Guide');
});

async function send(method: string, path: string, sent?: object) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(sent && { body: JSON.stringify(sent) }),
  });
  const text = await response.text();
  expect(text).not.toContain(value);
  expect(response.headers.get('cache-control')).toBe('no-store');
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}

const create = (sent: object = {}) =>
  send('POST', `/${AGENT}/secrets`, { name: 'SHOP_TOKEN', value, ...body, ...sent });
const update = (sent: object = {}, name = 'SHOP_TOKEN') =>
  send('PUT', `/${AGENT}/secrets/${name}`, { ...body, ...sent });
const list = async (): Promise<AgentSecretsResponse> =>
  (await send('GET', `/${AGENT}/secrets`)).body;

async function storedValue(): Promise<string | null> {
  const { secrets } = await db.findCodingSecrets({ agentId: AGENT, userId: actor });
  const stored = secrets[0]?.value;
  return stored == null ? null : decryptCredential(stored);
}

describe('the secrets of an agent, for its editors', () => {
  it('are saved encrypted and answered without the value', async () => {
    const saved = await create({ note: '  From the settings of the shop  ' });
    expect(saved.status).toBe(201);
    const expected: AgentSecret = {
      ...body,
      name: 'SHOP_TOKEN',
      note: 'From the settings of the shop',
      saved: true,
      setAt: expect.any(String),
      setBy: { id: editor, name: 'Mira Example' },
    };
    expect(saved.body).toEqual(expected);
    expect((await list()).secrets).toEqual([expected]);
    const raw = await mongoose.models.AgentSecret.findOne({}).select('+value').lean();
    expect(JSON.stringify(raw)).not.toContain(value);
    await expect(storedValue()).resolves.toBe(value);
  });

  it.each([
    ['invalid_name', { name: 'shop-token' }],
    ['invalid_name', { name: 'PATH' }],
    ['invalid_name', { name: 'GIT_SSH_COMMAND' }],
    ['invalid_value', { value: 'short' }],
    ['invalid_value', { value: 'two\nlines of text' }],
    ['invalid_hosts', { hosts: ['*.example.com'] }],
    ['invalid_hosts', { hosts: ['10.0.0.1'] }],
    ['invalid_hosts', { hosts: ['api.example.com:8443'] }],
    ['invalid_hosts', { hosts: Array.from({ length: 11 }, (_, i) => `h${i}.example.com`) }],
    ['hosts_needed', { hosts: [] }],
    ['note_too_long', { note: 'n'.repeat(301) }],
    ['invalid_request', { value: undefined }],
    ['invalid_request', { uses: { coding: true, everything: true } }],
  ])('are refused as %s: %j', async (code, sent) => {
    const refused = await create(sent);
    expect(refused).toEqual({ status: 400, body: { code, error: expect.any(String) } });
    expect((await list()).secrets).toEqual([]);
  });

  it('need no host while coding tools do not use them', async () => {
    const saved = await create({ hosts: [], uses: { coding: false } });
    expect(saved.status).toBe(201);
  });

  it('never replace one of the same name when one is added', async () => {
    await create();
    beforeSave = undefined;
    const again = await create({ value: 'another-made-up-value' });
    expect(again).toMatchObject({ status: 409, body: { code: 'name_taken' } });
    await expect(storedValue()).resolves.toBe(value);
  });

  it('keep within the limit of the operator', async () => {
    config = { endpoints: { agents: { secrets: { maxPerAgent: 1, maxNoteLength: 0 } } } } as never;
    await create();
    const over = await create({ name: 'SECOND' });
    expect(over.body.code).toBe('too_many_secrets');
    const noted = await update({ note: 'n' });
    expect(noted.body.code).toBe('note_too_long');
    expect((await list()).limits).toEqual({ maxPerAgent: 1, maxNoteLength: 0 });
  });

  it('fit into one command together, and can always be made shorter', async () => {
    const long = 'v'.repeat(8192);
    const names = Array.from({ length: 7 }, (_, index) => `LONG_${index}`);
    for (const name of names) expect((await create({ name, value: long })).status).toBe(201);
    const over = await create({ value: long, uses: { coding: false } });
    expect(over).toMatchObject({ status: 400, body: { code: 'values_too_long' } });
    expect((await create()).status).toBe(201);
    expect((await update({ value: long })).body.code).toBe('values_too_long');
    expect((await update({ value: 'v'.repeat(70_000) })).body.code).toBe('invalid_value');
    expect((await update({ value: 'made-up-value' }, names[0])).status).toBe(200);
    expect((await update({ value: long })).status).toBe(200);
  });

  it('can be replaced where a saved value cannot be read any more', async () => {
    await create();
    await mongoose.models.AgentSecret.updateOne({ name: 'SHOP_TOKEN' }, { value: 'unreadable' });
    expect((await update({ value: 'made-up-value' })).status).toBe(200);
    await expect(storedValue()).resolves.toBe('made-up-value');
  });

  it('are taken back where the agent was deleted, or the limit reached, during the save', async () => {
    config = { endpoints: { agents: { secrets: { maxPerAgent: 1, maxNoteLength: 9 } } } } as never;
    beforeSave = () =>
      db.createAgentSecret({ ...body, agentId: AGENT, name: 'FIRST', value: 'x', setBy: 'y' });
    expect((await create()).body.code).toBe('too_many_secrets');
    expect((await list()).secrets.map(({ name }) => name)).toEqual(['FIRST']);
    beforeSave = () => mongoose.models.Agent.deleteMany({});
    await db.deleteAgentSecret({ agentId: AGENT, name: 'FIRST' });
    expect((await create()).body.code).toBe('agent_not_found');
    await expect(db.listAgentSecrets([AGENT])).resolves.toEqual([]);
  });

  it('change without the value for the one who saved it', async () => {
    await create();
    const hosts = ['api.example.com', 'eu.example.com'];
    const wider = await update({ hosts, note: 'New' });
    expect(wider).toMatchObject({ status: 200, body: { hosts, note: 'New' } });
    await expect(storedValue()).resolves.toBe(value);
  });

  it('need the value again when another editor sends it to more hosts', async () => {
    await create();
    actor = await addUser('Noor Example');
    const hosts = ['api.example.com', 'eu.example.com'];
    expect(await update({ hosts })).toMatchObject({ status: 409, body: { code: 'value_needed' } });
    expect((await update({ hosts: [], uses: { coding: false } })).status).toBe(200);
    const replaced = await update({ hosts, value: 'the-second-made-up' });
    expect(replaced.body).toMatchObject({ hosts, setBy: { id: actor, name: 'Noor Example' } });
    await expect(storedValue()).resolves.toBe('the-second-made-up');
    expect((await update({}, 'MISSING')).body.code).toBe('secret_not_found');
  });

  it('say that a value is gone with the account that saved it', async () => {
    await create();
    await db.loseAgentSecretsOfUser(editor);
    const [secret] = (await list()).secrets;
    expect(secret).toEqual({ ...body, name: 'SHOP_TOKEN', saved: false, lost: 'account_deleted' });
    expect((await update()).body.code).toBe('value_needed');
  });

  it('are removed, and each change is recorded without the value', async () => {
    await create();
    expect((await send('DELETE', `/${AGENT}/secrets/SHOP_TOKEN`)).status).toBe(204);
    expect((await send('DELETE', `/${AGENT}/secrets/SHOP_TOKEN`)).status).toBe(204);
    expect((await list()).secrets).toEqual([]);
    const entries = recordAuditEntry.mock.calls.map(([entry]) => entry);
    expect(entries).toEqual([
      expect.objectContaining({
        action: 'agent_secret.set',
        metadata: { secret: 'SHOP_TOKEN', hosts: 'api.example.com' },
      }),
      expect.objectContaining({ action: 'agent_secret.removed' }),
    ]);
    expect(JSON.stringify(entries)).not.toContain(value);
  });

  it('are not saved while the operator has them turned off, and can still be removed', async () => {
    await create();
    config = { endpoints: { agents: { capabilities: [] } } } as never;
    expect((await update()).body.code).toBe('secrets_disabled');
    expect((await create({ name: 'SECOND' })).body.code).toBe('secrets_disabled');
    expect((await send('DELETE', `/${AGENT}/secrets/SHOP_TOKEN`)).status).toBe(204);
  });

  it('come with who can run the agent, each counted once', async () => {
    const agent = await db.getAgent({ id: AGENT });
    const person = new mongoose.Types.ObjectId();
    const grant = (resourceType: ResourceType, principalId: mongoose.Types.ObjectId) => ({
      resourceType,
      principalId,
      resourceId: agent?._id,
      principalType: PrincipalType.USER,
      principalModel: PrincipalModel.USER,
      permBits: PermissionBits.VIEW,
    });
    await mongoose.models.AclEntry.create([
      grant(ResourceType.AGENT, person),
      grant(ResourceType.REMOTE_AGENT, person),
      grant(ResourceType.AGENT, new mongoose.Types.ObjectId()),
    ]);
    expect((await list()).audience).toEqual({ public: false, users: 2, groups: 0, roles: 0 });
  });
});

describe('the values of a person for the secrets of agents', () => {
  const hosts = body.hosts;
  const mine = async (path = '') => (await send('GET', `/mine${path}`)).body.secrets;
  const save = (sent: object = {}) =>
    send('PUT', `/mine/${AGENT}/SHOP_TOKEN`, { value: 'my-made-up-value', hosts, ...sent });

  beforeEach(async () => {
    await create({ note: 'From the shop' });
    actor = await addUser('Noor Example');
  });

  it('are saved for that person and never answered', async () => {
    const needed = { agentId: AGENT, agentName: 'Shop Guide', name: 'SHOP_TOKEN', hosts };
    expect(await mine()).toEqual([]);
    expect(await mine(`/${AGENT}`)).toEqual([{ ...needed, note: 'From the shop' }]);
    const saved = await save();
    const expected = { ...needed, note: 'From the shop', setAt: expect.any(String) };
    expect(saved).toEqual({ status: 200, body: expected });
    expect(await mine(`/${AGENT}`)).toEqual([expected]);
    expect(await mine()).toEqual([expected]);
    actor = editor;
    expect(await mine()).toEqual([]);
    expect(JSON.stringify(await list())).not.toContain('Noor');
  });

  it('are not asked of the person whose value the agent has', async () => {
    actor = editor;
    expect(await mine(`/${AGENT}`)).toEqual([]);
  });

  it('go only to the hosts that the person was shown', async () => {
    await save();
    const wider = [...hosts, 'eu.example.com'];
    const person = actor;
    actor = editor;
    await update({ hosts: wider });
    actor = person;
    expect(await mine()).toEqual([
      expect.objectContaining({ hosts, newHosts: ['eu.example.com'] }),
    ]);
    await save({ hosts: [...wider, 'elsewhere.example.com'] });
    const { own } = await db.findCodingSecrets({ agentId: AGENT, userId: actor });
    expect(own[0].hosts).toEqual(wider);
    expect((await save({ hosts: ['elsewhere.example.com'] })).body.code).toBe('invalid_hosts');
  });

  it('are refused where the agent has no such secret, also when it goes during the save', async () => {
    const missing = await send('PUT', `/mine/${AGENT}/OTHER`, { value: 'my-made-up', hosts });
    expect(missing.body.code).toBe('secret_not_found');
    beforeSave = () => db.deleteAgentSecret({ agentId: AGENT, name: 'SHOP_TOKEN' });
    expect((await save()).body.code).toBe('secret_not_found');
    await expect(db.listOwnAgentSecrets({ userId: actor })).resolves.toEqual([]);
  });

  it('fit into one command together', async () => {
    const long = 'v'.repeat(8192);
    const person = actor;
    const saveAs = (name: string) => send('PUT', `/mine/${AGENT}/${name}`, { value: long, hosts });
    for (let index = 0; index < 8; index += 1) {
      actor = editor;
      await create({ name: `LONG_${index}` });
      actor = person;
      const { status, body: answer } = await saveAs(`LONG_${index}`);
      expect([status, answer.code]).toEqual(
        index < 7 ? [200, undefined] : [400, 'values_too_long'],
      );
    }
  });

  it('stay listed without the name of an agent the person can no longer open', async () => {
    await save();
    open = [];
    expect(await mine()).toEqual([
      { agentId: AGENT, name: 'SHOP_TOKEN', hosts: [], setAt: expect.any(String) },
    ]);
    expect((await send('DELETE', `/mine/${AGENT}/SHOP_TOKEN`)).status).toBe(204);
    expect(await mine()).toEqual([]);
  });
});
