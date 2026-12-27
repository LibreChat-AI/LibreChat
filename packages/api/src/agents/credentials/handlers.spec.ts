import express from 'express';
import mongoose from 'mongoose';
import { createServer } from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import {
  AgentCapabilities,
  PermissionBits,
  PrincipalModel,
  PrincipalType,
  ResourceType,
} from 'librechat-data-provider';
import type { AgentSecretsResponse, AgentSecretStatus, TPlugin } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { AgentSecretHandlerDeps, AgentSecretRequestContext } from './handlers';
import type { ListServerTools } from '~/agents/authority/groups';
import type { ParsedServerConfig } from '~/mcp/types';
import type { AgentSecretReader } from './store';
import { createAgentSecretHandlers } from './handlers';
import { createAgentSecretReader } from './store';
import { createServerKeyReader } from './server';

/** The package reads its key while it loads, so a made-up one has to be there before. */
jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY ??= 'a'.repeat(64);
  process.env.CREDS_IV ??= 'b'.repeat(32);
  return jest.requireActual('@librechat/data-schemas');
});

const AGENT = 'agent_1';
const secret = 'made-up-azure-key';
const plugin = (pluginKey: string, fields: string[]) => ({
  name: pluginKey,
  pluginKey,
  authConfig: fields.map((authField) => ({ authField, label: authField, description: '' })),
});
const manifest: Record<string, TPlugin> = {
  calculator: plugin('calculator', []),
  flux: plugin('flux', ['FLUX_API_KEY||OTHER_KEY']),
  'azure-ai-search': plugin('azure-ai-search', [
    'AZURE_AI_SEARCH_SERVICE_ENDPOINT',
    'AZURE_AI_SEARCH_INDEX_NAME',
    'AZURE_AI_SEARCH_API_KEY',
  ]),
};
const files = {
  type: 'streamable-http',
  url: 'https://files.example.test/mcp',
  requiresOAuth: false,
  headers: { Authorization: 'Bearer {{KEY}}' },
  customUserVars: { KEY: { title: 'Key', description: '' } },
} as unknown as ParsedServerConfig;
const azure = {
  AZURE_AI_SEARCH_SERVICE_ENDPOINT: 'https://search.example.test',
  AZURE_AI_SEARCH_INDEX_NAME: 'products',
  AZURE_AI_SEARCH_API_KEY: secret,
};

let mongo: MongoMemoryServer;
let server: Server;
let base: string;
let editor: string;
let db: ReturnType<typeof createMethods>;
let read: AgentSecretReader;
let config: AgentSecretRequestContext['config'];
let beforeSave: (() => Promise<unknown>) | undefined;
let servers: Record<string, ParsedServerConfig>;
let mayUseServers: boolean;
const listTools = jest.fn<ReturnType<ListServerTools>, Parameters<ListServerTools>>();
let onTestFinished: (() => void) | undefined;
const recordAuditEntry = jest.fn<Promise<void>, unknown[]>(async () => undefined);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  db = createMethods(mongoose);
  read = createAgentSecretReader(db);
  const deps: AgentSecretHandlerDeps = {
    env: {},
    manifest,
    recordAuditEntry,
    mcp: {
      listTools,
      canUse: async () => mayUseServers,
      resolve: async () => servers,
      readKey: createServerKeyReader(db),
    },
    db: {
      ...db,
      saveAgentSecret: async (input) => {
        await beforeSave?.();
        return db.saveAgentSecret(input);
      },
    },
  };
  const handlers = createAgentSecretHandlers(deps);
  const access: RequestHandler = async (req, _res, next) => {
    const agent = await db.getAgent({ id: req.params.id });
    const user = { id: editor, _id: editor, name: 'Made-up Editor' };
    Object.assign(req, { user, config, resourceAccess: { resourceInfo: agent ?? undefined } });
    next();
  };
  const app = express();
  app.use(express.json());
  app.get('/:id/secrets', access, handlers.list as unknown as RequestHandler);
  app.put('/:id/secrets/:slot', access, handlers.save as unknown as RequestHandler);
  app.delete('/:id/secrets/:slot', access, handlers.remove as unknown as RequestHandler);
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await mongo.stop();
});

afterEach(() => {
  onTestFinished?.();
  onTestFinished = undefined;
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  recordAuditEntry.mockClear();
  beforeSave = undefined;
  config = undefined;
  mayUseServers = true;
  servers = { 'My files': files };
  listTools.mockReset().mockResolvedValue(['read_mcp_My_files']);
  const user = await mongoose.models.User.create({
    name: 'Made-up Editor',
    email: 'editor@example.test',
    provider: 'local',
  });
  editor = String(user._id);
  await db.createAgent({
    id: AGENT,
    name: 'Made-up Agent',
    provider: 'test',
    model: 'test-model',
    author: user._id,
    tools: ['calculator', 'flux', 'azure-ai-search'],
    tool_keys: { 'azure-ai-search': 'agent' },
  });
});

async function send<T>(method: string, slot = '', fields?: object, id = AGENT) {
  const response = await fetch(`${base}/${id}/secrets${slot && `/${slot}`}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(fields && { body: JSON.stringify({ fields }) }),
  });
  const text = await response.text();
  expect(text).not.toContain(secret);
  expect(response.headers.get('cache-control')).toBe('no-store');
  return { status: response.status, body: JSON.parse(text) as T };
}
const list = async () => (await send<AgentSecretsResponse>('GET')).body;
const slotOf = async (slot: string) => (await list()).slots.find((entry) => entry.slot === slot);

describe('saving a key', () => {
  it('stores it for the agent, says who saved it, and hands no value back', async () => {
    const saved = await send<AgentSecretStatus>('PUT', 'azure-ai-search', azure);
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({
      slot: 'azure-ai-search',
      attached: true,
      choice: 'agent',
      secret: { fields: Object.keys(azure), setBy: { id: editor, name: 'Made-up Editor' } },
    });
    expect(JSON.stringify(saved.body)).not.toContain('products');
    await expect(slotOf('azure-ai-search')).resolves.toEqual(saved.body);
    await expect(read({ agentId: AGENT, slot: 'azure-ai-search' })).resolves.toEqual(azure);

    const row = await mongoose.models.AgentSecret.findOne({}).select('+value').lean();
    expect(JSON.stringify(row)).not.toContain(secret);
  });

  it('is recorded with the names of the fields', async () => {
    await send('PUT', 'azure-ai-search', azure);
    await send('DELETE', 'azure-ai-search');
    await send('DELETE', 'azure-ai-search');
    const entries = recordAuditEntry.mock.calls.map(([entry]) => entry);
    expect(entries).toEqual([
      expect.objectContaining({
        action: 'agent_secret.set',
        target: { type: 'agent_secret', id: `${AGENT}:azure-ai-search`, name: 'Made-up Agent' },
        metadata: { slot: 'azure-ai-search', fields: Object.keys(azure).join(',') },
      }),
      expect.objectContaining({ action: 'agent_secret.removed' }),
    ]);
    expect(JSON.stringify(entries)).not.toContain(secret);
  });

  it('takes the whole key, so an address is never changed under a key that is there', async () => {
    await send('PUT', 'azure-ai-search', azure);
    const moved = { AZURE_AI_SEARCH_SERVICE_ENDPOINT: 'https://other.example.test' };
    const answer = await send('PUT', 'azure-ai-search', moved);
    expect(answer).toMatchObject({
      status: 400,
      body: {
        code: 'invalid_fields',
        fields: ['AZURE_AI_SEARCH_INDEX_NAME', 'AZURE_AI_SEARCH_API_KEY'],
      },
    });
    await expect(read({ agentId: AGENT, slot: 'azure-ai-search' })).resolves.toEqual(azure);
  });

  it('does not keep an optional field that the new key leaves out', async () => {
    const first = {
      searchProvider: 'searxng',
      searxngInstanceUrl: 'https://1.1.1.1',
      searxngApiKey: secret,
      firecrawlApiKey: 'made-up-firecrawl',
    };
    expect(await send('PUT', 'web_search', first)).toMatchObject({ status: 200 });
    const { searxngApiKey: _key, ...second } = { ...first, searxngInstanceUrl: 'https://1.0.0.1' };
    expect(await send('PUT', 'web_search', second)).toMatchObject({ status: 200 });
    await expect(read({ agentId: AGENT, slot: 'web_search' })).resolves.toEqual(second);
  });

  it('refuses web search keys that would not work', async () => {
    const answer = await send('PUT', 'web_search', {
      searchProvider: 'tavily',
      serperApiKey: secret,
    });
    expect(answer).toMatchObject({
      status: 400,
      body: { code: 'invalid_fields', fields: ['tavilyApiKey'] },
    });
    await expect(mongoose.models.AgentSecret.countDocuments()).resolves.toBe(0);
  });

  it.each([
    ['a tool that takes no key', 'calculator', azure, 'unknown_slot'],
    ['a tool that does not exist', 'constructor', azure, 'unknown_slot'],
    ['an MCP server', 'mcp_files', { KEY: secret }, 'unknown_slot'],
    [
      'a field the tool does not have',
      'flux',
      { FLUX_API_KEY: 'a', NODE_ENV: 'b' },
      'invalid_fields',
    ],
    ['a field of the deployment', 'flux', { OTHER_KEY: secret }, 'invalid_fields'],
    ['an empty value', 'flux', { FLUX_API_KEY: '  ' }, 'invalid_fields'],
    ['a value that is no text', 'flux', { FLUX_API_KEY: { $ne: '' } }, 'invalid_fields'],
    ['a value beyond the limit', 'flux', { FLUX_API_KEY: 'x'.repeat(8193) }, 'value_too_long'],
  ])('refuses %s', async (_name, slot, fields, code) => {
    expect(await send('PUT', slot, fields)).toMatchObject({ status: 400, body: { code } });
    await expect(mongoose.models.AgentSecret.countDocuments()).resolves.toBe(0);
  });

  it('keeps to the limits of the deployment, and still replaces a key at the limit', async () => {
    config = {
      endpoints: { agents: { toolKeys: { maxPerAgent: 1, maxValueLength: 30 } } },
    } as unknown as typeof config;
    const flux = (FLUX_API_KEY: string) => send('PUT', 'flux', { FLUX_API_KEY });
    expect(await flux('x'.repeat(31))).toMatchObject({ body: { code: 'value_too_long' } });
    expect((await flux('made-up-one')).status).toBe(200);
    expect((await flux('made-up-two')).status).toBe(200);
    expect(await send('PUT', 'azure-ai-search', azure)).toMatchObject({
      status: 400,
      body: { code: 'too_many_keys' },
    });
  });

  it('keeps to the limit where two editors save a first key at the same time', async () => {
    config = {
      endpoints: { agents: { toolKeys: { maxPerAgent: 1, maxValueLength: 100 } } },
    } as unknown as typeof config;
    let waiting = 0;
    let release: () => void = () => undefined;
    const both = new Promise<void>((resolve) => (release = resolve));
    beforeSave = async () => {
      if (++waiting === 2) release();
      await both;
    };
    const answers = await Promise.all([
      send<{ code?: string }>('PUT', 'flux', { FLUX_API_KEY: secret }),
      send<{ code?: string }>('PUT', 'azure-ai-search', azure),
    ]);
    const kept = answers.filter(({ status }) => status === 200);
    const refused = answers.filter(({ body }) => body.code === 'too_many_keys');
    expect(refused.length).toBeGreaterThan(0);
    expect(kept.length + refused.length).toBe(2);
    await expect(mongoose.models.AgentSecret.countDocuments()).resolves.toBe(kept.length);
  });

  it('is refused where agent keys are turned off, while removing one still works', async () => {
    await send('PUT', 'flux', { FLUX_API_KEY: secret });
    config = {
      endpoints: { agents: { capabilities: [AgentCapabilities.tools] } },
    } as unknown as typeof config;
    expect(await send('PUT', 'flux', { FLUX_API_KEY: secret })).toMatchObject({
      status: 403,
      body: { code: 'agent_keys_disabled' },
    });
    expect((await send('DELETE', 'flux')).status).toBe(200);
    await expect(mongoose.models.AgentSecret.countDocuments()).resolves.toBe(0);
  });

  it('leaves nothing behind where the agent is deleted at the same time', async () => {
    beforeSave = () => db.deleteAgent({ id: AGENT });
    expect(await send('PUT', 'flux', { FLUX_API_KEY: secret })).toMatchObject({
      status: 404,
      body: { code: 'agent_not_found' },
    });
    await expect(mongoose.models.AgentSecret.countDocuments()).resolves.toBe(0);
  });

  it('is refused for an agent that does not exist', async () => {
    expect(await send('PUT', 'flux', { FLUX_API_KEY: secret }, 'agent_none')).toMatchObject({
      status: 404,
      body: { code: 'agent_not_found' },
    });
  });

  it('answers a failure of the store without its text', async () => {
    beforeSave = () => Promise.reject(new Error(`mongodb://name:${secret}@db`));
    expect(await send('PUT', 'flux', { FLUX_API_KEY: secret })).toEqual({
      status: 500,
      body: { code: 'internal_error', error: 'The request could not be completed' },
    });
  });
});

describe('a key for an MCP server', () => {
  const slot = 'mcp_My files';
  const put = (KEY = secret) => send<AgentSecretStatus>('PUT', encodeURIComponent(slot), { KEY });

  it('is saved for the server as it is now, and answers with the tools it opens', async () => {
    await db.updateAgent({ id: AGENT }, { tools: ['flux', 'read_mcp_My_files'] });
    const { status, body } = await put();
    expect(status).toBe(200);
    expect(body).toMatchObject({ slot, attached: true, tools: ['read_mcp_My_files'] });
    const [user, name, bound] = listTools.mock.calls[0];
    expect([user.id, name]).toEqual([editor, 'My files']);
    expect(bound.agentKey).toEqual({ agentId: AGENT, allowed: true });
    await expect(slotOf(slot)).resolves.toMatchObject({
      fields: [{ name: 'KEY', required: true, sensitive: true }],
      secret: { fields: ['KEY'] },
    });
    await expect(
      createServerKeyReader(db)({ agentId: AGENT, serverName: 'My files', server: files }),
    ).resolves.toEqual({ KEY: secret });
  });

  it('stays saved where the server does not answer, and says so', async () => {
    listTools.mockRejectedValue(new Error(`refused ${secret}`));
    await expect(put()).resolves.toMatchObject({ status: 200, body: { tools: null } });
    await expect(mongoose.models.AgentSecret.countDocuments()).resolves.toBe(1);
  });

  it('is shown as not used once the server has another address or is gone', async () => {
    await put();
    await expect(slotOf(slot)).resolves.not.toHaveProperty('problem');
    servers = { 'My files': { ...files, url: 'https://other.example.test/mcp' } as typeof files };
    await expect(slotOf(slot)).resolves.toMatchObject({ problem: 'server_changed' });
    servers = {};
    await expect(slotOf(slot)).resolves.toMatchObject({ problem: 'server_not_allowed' });
  });

  it.each([
    ['signs the person in', () => (servers = { 'My files': { ...files, requiresOAuth: true } })],
    ['the editor cannot reach', () => (servers = {})],
    ['the editor may not use', () => (mayUseServers = false)],
  ])('is not taken for a server that %s', async (_name, prepare) => {
    prepare();
    await expect(put()).resolves.toMatchObject({ status: 400, body: { code: 'unknown_slot' } });
    expect(listTools).not.toHaveBeenCalled();
    await expect(mongoose.models.AgentSecret.countDocuments()).resolves.toBe(0);
  });
});

describe('what the editors of an agent see', () => {
  it('names the tools that take a key, with the fields of each', async () => {
    const { slots } = await list();
    expect(slots).toEqual([
      {
        slot: 'flux',
        attached: true,
        fields: [{ name: 'FLUX_API_KEY', required: true, sensitive: true }],
      },
      {
        slot: 'azure-ai-search',
        attached: true,
        choice: 'agent',
        fields: [
          { name: 'AZURE_AI_SEARCH_SERVICE_ENDPOINT', required: true, sensitive: false },
          { name: 'AZURE_AI_SEARCH_INDEX_NAME', required: true, sensitive: false },
          { name: 'AZURE_AI_SEARCH_API_KEY', required: true, sensitive: true },
        ],
      },
    ]);
  });

  it('says that a key is gone with the account that saved it', async () => {
    await send('PUT', 'azure-ai-search', azure);
    await db.loseAgentSecretsOfUser(editor);
    const status = await slotOf('azure-ai-search');
    expect(status).toMatchObject({ choice: 'agent', lost: 'account_deleted' });
    expect(status).not.toHaveProperty('secret');
  });

  it('still lists the key of a tool that was taken off the agent', async () => {
    await send('PUT', 'flux', { FLUX_API_KEY: secret });
    await db.updateAgent({ id: AGENT }, { tools: ['calculator'] });
    expect((await list()).slots).toEqual([
      expect.objectContaining({ slot: 'flux', attached: false }),
    ]);
  });

  it('counts who may run the agent, in the chat or over the API', async () => {
    const { _id: resourceId } = (await db.getAgent({ id: AGENT })) ?? {};
    const person = new mongoose.Types.ObjectId();
    const grant = (resourceType: ResourceType, principalType: PrincipalType, principal: object) =>
      mongoose.models.AclEntry.create({
        resourceId,
        resourceType,
        principalType,
        permBits: PermissionBits.VIEW,
        grantedBy: editor,
        ...principal,
      });
    const user = { principalId: person, principalModel: PrincipalModel.USER };
    const group = {
      principalId: new mongoose.Types.ObjectId(),
      principalModel: PrincipalModel.GROUP,
    };
    await grant(ResourceType.AGENT, PrincipalType.USER, user);
    await grant(ResourceType.REMOTE_AGENT, PrincipalType.USER, user);
    await grant(ResourceType.REMOTE_AGENT, PrincipalType.GROUP, group);
    expect((await list()).audience).toEqual({ public: false, users: 1, groups: 1, roles: 0 });
    await grant(ResourceType.AGENT, PrincipalType.PUBLIC, {});
    expect((await list()).audience.public).toBe(true);
  });
});

describe('an agent with a key', () => {
  it('takes the choice along into a copy and an older version, but no key', async () => {
    await send('PUT', 'azure-ai-search', azure);
    const agent = await db.getAgent({ id: AGENT });
    await db.createAgent({
      id: 'agent_copy',
      name: 'Copy',
      provider: 'test',
      model: 'test-model',
      author: agent?.author,
      tools: agent?.tools,
      tool_keys: agent?.tool_keys,
    });
    const copy = await send<AgentSecretsResponse>('GET', '', undefined, 'agent_copy');
    expect(copy.body.slots[1]).toMatchObject({ slot: 'azure-ai-search', choice: 'agent' });
    expect(copy.body.slots[1]).not.toHaveProperty('secret');

    await db.updateAgent({ id: AGENT }, { tool_keys: {} });
    await db.revertAgentVersion({ id: AGENT }, 0);
    await expect(slotOf('azure-ai-search')).resolves.toMatchObject({ choice: 'agent' });
  });

  it.each([
    ['the agent is deleted', () => db.deleteAgent({ id: AGENT })],
    ['the account of its only owner is deleted', () => db.deleteUserAgents(editor)],
  ])('leaves no key that is saved while %s', async (_name, erase) => {
    const { Agent, AgentSecret } = mongoose.models;
    /** The last moment at which a save still finds the agent. */
    const names = ['deleteOne', 'deleteMany'] as const;
    for (const name of names) {
      const run = Agent[name];
      const value = async (...args: unknown[]) => {
        await db.saveAgentSecret({
          agentId: AGENT,
          slot: 'flux',
          fields: [],
          value: 'sealed',
          setBy: editor,
        });
        return Reflect.apply(run, Agent, args);
      };
      Object.defineProperty(Agent, name, { configurable: true, value });
    }
    onTestFinished = () => names.forEach((name) => Reflect.deleteProperty(Agent, name));
    await erase();
    await expect(Agent.countDocuments({ id: AGENT })).resolves.toBe(0);
    await expect(AgentSecret.countDocuments()).resolves.toBe(0);
  });

  it('is deleted together with its keys, and other agents keep theirs', async () => {
    await send('PUT', 'flux', { FLUX_API_KEY: secret });
    await db.saveAgentSecret({
      agentId: 'agent_2',
      slot: 'flux',
      fields: [],
      value: 'sealed',
      setBy: editor,
    });
    await db.deleteAgent({ id: AGENT });
    const left = await mongoose.models.AgentSecret.find({}).lean();
    expect(left.map(({ agentId }) => agentId)).toEqual(['agent_2']);
  });
});
