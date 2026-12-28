const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const passport = require('passport');
const jwt = require('jsonwebtoken');
const { MongoMemoryServer } = require('mongodb-memory-server');
const {
  Constants,
  EModelEndpoint,
  PrincipalType,
  PrincipalModel,
  ResourceType,
  PermissionBits,
} = require('librechat-data-provider');
const { createStreamServices, GenerationJobManager, ErrorController } = require('@librechat/api');
const { createModels, createHandoffStore, runAsSystem } = require('@librechat/data-schemas');

jest.unmock('~/config');

const endpoint = EModelEndpoint.agents;
const model = 'gpt-4o-mini';
const agentId = 'agent_handoff_integration';
const text = 'Continue the approved branch.';
const base = '/api/agents/session-handoff';
const path = `${base}/confirmations`;
let configDir;
let disabled;
let policy;
let agent;
let mongo;
let provider;
let mcp;
let app;
let owner;
let other;
let db;
let store;
const calls = [];
const providerRoutes = [];
let failure;

beforeAll(async () => {
  configDir = fs.mkdtempSync(join(os.tmpdir(), 'handoff-'));
  const config = join(configDir, 'librechat.yaml');
  fs.writeFileSync(config, 'version: 1.3.19\nsessionHandoff: true\n');
  jest.replaceProperty(process, 'env', {
    ...process.env,
    BAN_VIOLATIONS: 'false',
    OPENAI_MODERATION: 'false',
    FORK_USER_MAX: '100',
    FORK_IP_MAX: '100',
    CONFIG_PATH: config,
    OPENAI_MODELS: model,
  });
  provider = http.createServer(async (req, res) => {
    providerRoutes.push(req.url);
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ object: 'list', data: [{ id: model, object: 'model' }] }));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push(JSON.parse(Buffer.concat(chunks).toString()));
    const chunk = {
      id: 'handoff-fixture',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [
        { index: 0, delta: { role: 'assistant', content: 'Copy answer' }, finish_reason: 'stop' },
      ],
    };
    res.setHeader('content-type', 'text/event-stream');
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  process.env.OPENAI_REVERSE_PROXY = `http://127.0.0.1:${provider.address().port}/v1`;

  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  db = require('~/models');
  const { createMCPServersRegistry, createMCPManager } = require('~/config');
  createMCPServersRegistry(mongoose);
  mcp = await createMCPManager({});
  const { createChatReadinessGate } = require('@librechat/api');
  const configService = require('~/server/services/Config');
  const getConfig = configService.getAppConfig;
  jest.spyOn(configService, 'getAppConfig').mockImplementation(async (options) => {
    const config = await getConfig(options);
    if (disabled) return { ...config, config: { ...config.config, sessionHandoff: false } };
    return policy ? policy(config) : config;
  });
  store = await createHandoffStore(mongoose.connection.db);
  const storage = require('@librechat/data-schemas');
  jest.spyOn(storage, 'createHandoffStore').mockResolvedValue({
    ...store,
    async record(...args) {
      const recorded = await store.record(...args);
      if (recorded && failure === 'record') throw new Error('Lost copy acknowledgment');
      return recorded;
    },
    async bind(...args) {
      const bound = await store.bind(...args);
      if (bound && failure === 'bind') throw new Error('Lost admission acknowledgment');
      return bound;
    },
  });
  const router = require('~/server/routes/agents/sessionHandoff');
  await runAsSystem(async () => {
    await db.initializeRoles();
    [owner, other] = await mongoose.models.User.create(
      ['owner', 'other'].map((name) => ({
        email: `${name}@example.test`,
        name,
        username: name,
        role: 'ADMIN',
        provider: 'local',
        emailVerified: true,
        tenantId: 'handoff-tenant',
      })),
    );
    agent = await mongoose.models.Agent.create({
      id: agentId,
      author: owner._id,
      name: 'Target',
      provider: EModelEndpoint.openAI,
      model,
      tenantId: owner.tenantId,
    });
    await mongoose.models.AclEntry.create({
      principalType: PrincipalType.USER,
      principalModel: PrincipalModel.USER,
      principalId: owner._id,
      resourceType: ResourceType.AGENT,
      resourceId: agent._id,
      permBits: PermissionBits.VIEW,
      tenantId: owner.tenantId,
    });
  });
  GenerationJobManager.configure({ ...createStreamServices(), cleanupOnComplete: false });
  GenerationJobManager.initialize();
  passport.use(require('~/strategies/jwtStrategy')());
  app = express();
  app.use(express.json(), passport.initialize());
  app.use(
    base,
    router(
      createChatReadinessGate(
        () => true,
        () => false,
      ),
    ),
  );
  app.use(ErrorController);
}, 120_000);

afterAll(async () => {
  if (app) await GenerationJobManager.destroy();
  await mcp?.disconnectAppServers();
  await mongoose.disconnect();
  await mongo?.stop();
  if (provider) await new Promise((resolve) => provider.close(resolve));
  if (configDir) fs.rmSync(configDir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

function post(url, body, user = owner) {
  return authenticated(url, user).send(body);
}

function authenticated(url, user = owner, method = 'post') {
  return request(app)
    [method](url)
    .set(
      'User-Agent',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
    )
    .set('Authorization', `Bearer ${jwt.sign({ id: user.id }, process.env.JWT_SECRET)}`);
}

async function seedSource(answer = 'Source answer', runtime = false) {
  const conversationId = randomUUID();
  const root = randomUUID();
  const anchor = randomUUID();
  const scope = { user: owner.id, tenantId: owner.tenantId, conversationId, endpoint };
  await runAsSystem(async () => {
    await mongoose.models.Conversation.create({
      ...scope,
      agent_id: agentId,
      title: conversationId,
      ...(runtime && {
        agentEventBinding: {
          bindingId: 'old-binding',
          sourceKeyId: 'old-key',
          actorId: 'old-actor',
        },
        agentEventActorEpoch: 3,
        subagentThread: {
          rootConversationId: randomUUID(),
          parentConversationId: randomUUID(),
          parentMessageId: randomUUID(),
          parentToolCallId: 'old-tool',
          subagentType: 'old-agent',
          subagentKind: 'agent',
          depth: 1,
        },
      }),
    });
    await mongoose.models.Message.insertMany([
      {
        ...scope,
        messageId: root,
        parentMessageId: Constants.NO_PARENT,
        sender: 'User',
        text: 'Source question',
        isCreatedByUser: true,
      },
      {
        ...scope,
        messageId: anchor,
        parentMessageId: root,
        sender: 'Target',
        text: answer,
        isCreatedByUser: false,
      },
      {
        ...scope,
        messageId: randomUUID(),
        parentMessageId: root,
        sender: 'Target',
        text: 'Unapproved sibling',
        isCreatedByUser: false,
      },
    ]);
  });
  return { conversationId, root, anchor };
}

async function seed(runtime = false) {
  const { conversationId, root, anchor } = await seedSource(undefined, runtime);
  const { body } = await post(`${base}/proposals`, {
    conversationId,
    anchor,
    lineage: [root, anchor],
    targetAgent: agentId,
    input: text,
  }).expect(200);
  expect(body).toEqual({
    id: expect.any(String),
    messages: [
      {
        messageId: root,
        sender: 'User',
        isCreatedByUser: true,
        text: 'Source question',
        parts: [],
      },
      {
        messageId: anchor,
        sender: 'Target',
        isCreatedByUser: false,
        text: 'Source answer',
        parts: [],
      },
    ],
  });
  return { id: body.id, conversationId, anchor };
}

function read(id) {
  return runAsSystem(() =>
    mongoose.connection.db.collection('session_handoffs').findOne({ _id: id }),
  );
}

async function waitForSettlement(id) {
  for (let n = 0; n < 200; n++) {
    const row = await read(id);
    if (row?.admission?.status === 'settled') return row;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Handoff did not settle');
}

async function copies(source) {
  return runAsSystem(() =>
    mongoose.models.Conversation.countDocuments({ title: source, conversationId: { $ne: source } }),
  );
}

beforeEach(() => {
  calls.length = 0;
  providerRoutes.length = 0;
  failure = undefined;
});

it('rejects an altered same-owner approval and a different user, then copies and runs once', async () => {
  const { id, conversationId, anchor } = await seed();
  await request(app).post(path).send({ id, input: text }).expect(401);
  await post(path, { id, input: text }, other).expect(403);
  await post(path, { id, input: `${text} ` }).expect(403);
  expect(await read(id)).not.toHaveProperty('claim');
  expect(await copies(conversationId)).toBe(0);
  expect(providerRoutes).toHaveLength(0);

  const { body } = await post(path, { id, input: text }).expect(200);
  const { fact, admission } = await waitForSettlement(id);
  expect(body.conversationId).toBe(fact.conversationId);
  await authenticated(`${base}/receipts/${id}`, owner, 'get').expect(200, {
    status: 'settled',
    conversationId: fact.conversationId,
  });
  await authenticated(`${base}/receipts/${id}`, other, 'get').expect(403);
  expect(fact.anchor.sourceMessageId).toBe(anchor);
  expect(fact.anchor.messageId).not.toBe(anchor);
  expect(admission.turn).toMatchObject({
    agentId,
    conversationId: fact.conversationId,
    parentMessageId: fact.anchor.messageId,
    clientRequestId: id,
  });
  const rows = await runAsSystem(() =>
    mongoose.models.Message.find({ conversationId: fact.conversationId }).lean(),
  );
  expect(rows).toHaveLength(4);
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        messageId: admission.turn.userMessageId,
        parentMessageId: fact.anchor.messageId,
      }),
      expect.objectContaining({
        messageId: admission.turn.responseMessageId,
        parentMessageId: admission.turn.userMessageId,
        content: expect.arrayContaining([expect.objectContaining({ text: 'Copy answer' })]),
      }),
    ]),
  );
  expect(calls).toHaveLength(1);
  const contents = JSON.stringify(calls[0].messages.map(({ content }) => content));
  expect(contents).toContain('Source answer');
  expect(contents).toContain(text);
  expect(contents).not.toContain('Unapproved sibling');
  await post(path, { id, input: text }).expect(200, { copied: fact.conversationId });
  expect(await copies(conversationId)).toBe(1);
  expect(calls).toHaveLength(1);
});

it.each(['record', 'bind'])(
  'does not run after a committed %s loses its acknowledgment',
  async (operation) => {
    failure = operation;
    const { id, conversationId } = await seed();
    await post(path, { id, input: text }).expect(409);
    const row = await read(id);
    expect(row.fact.status).toBe('copied');
    if (operation === 'bind') expect(row.admission.status).toBe('bound');
    else expect(row).not.toHaveProperty('admission');
    await post(path, { id, input: text }).expect(200, { copied: row.fact.conversationId });
    expect(await copies(conversationId)).toBe(1);
    expect(providerRoutes).toHaveLength(0);
    const messages = await runAsSystem(() =>
      mongoose.models.Message.countDocuments({ conversationId: row.fact.conversationId }),
    );
    expect(messages).toBe(2);
  },
);

it('refuses the same owner when the selected source lineage changes after approval', async () => {
  const { id, conversationId, anchor } = await seed();
  await runAsSystem(() =>
    mongoose.models.Message.updateOne(
      { conversationId, messageId: anchor },
      { $set: { parentMessageId: Constants.NO_PARENT } },
    ),
  );
  await post(path, { id, input: text }).expect(403, {
    code: 'HANDOFF_DENIED',
    freshProposal: true,
  });
  expect(await read(id)).not.toHaveProperty('fact');
  expect(await copies(conversationId)).toBe(0);
  expect(providerRoutes).toHaveLength(0);
});

it.each([
  { text: 'Edited source answer' },
  { content: [{ type: 'text', text: { value: 'Edited rich source answer' } }] },
])('refuses an edited anchor with unchanged message and parent IDs (%j)', async (edit) => {
  const { id, conversationId, anchor } = await seed();
  await runAsSystem(() =>
    mongoose.models.Message.collection.updateOne(
      { conversationId, messageId: anchor },
      { $set: edit },
    ),
  );
  await post(path, { id, input: text }).expect(403);
  expect(await read(id)).not.toHaveProperty('fact');
  expect(await copies(conversationId)).toBe(0);
  expect(providerRoutes).toHaveLength(0);
});

it.each(['proposal', 'confirmation'])('refuses attachment-only history at %s', async (stage) => {
  const { conversationId, root, anchor } = await seedSource();
  const proposal = {
    conversationId,
    anchor,
    lineage: [root, anchor],
    targetAgent: agentId,
    input: text,
  };
  const approved =
    stage === 'confirmation'
      ? (await post(`${base}/proposals`, proposal).expect(200)).body
      : undefined;
  await runAsSystem(() =>
    mongoose.models.Message.collection.updateOne(
      { conversationId, messageId: root },
      { $set: { text: '', files: [{ file_id: randomUUID() }] } },
    ),
  );
  if (approved) {
    await post(path, { id: approved.id, input: text }).expect(403, {
      code: 'HANDOFF_DENIED',
      freshProposal: true,
    });
    expect(await read(approved.id)).not.toHaveProperty('fact');
  } else {
    await post(`${base}/proposals`, proposal).expect(403, { code: 'HANDOFF_DENIED' });
  }
  expect(await copies(conversationId)).toBe(0);
  expect(providerRoutes).toHaveLength(0);
});

it('refuses to issue an approval for a partial or oversized snapshot', async () => {
  const source = await seedSource('x'.repeat(512 * 1024));
  await post(`${base}/proposals`, {
    conversationId: source.conversationId,
    anchor: source.anchor,
    lineage: [source.root, source.anchor],
    targetAgent: agentId,
    input: text,
  }).expect(403);
  expect(await copies(source.conversationId)).toBe(0);
  expect(providerRoutes).toHaveLength(0);
});

it('does not enter authentication or handoff storage when the deployment flag is off', async () => {
  disabled = true;
  const auth = jest.spyOn(passport, 'authenticate');
  try {
    await post(`${base}/proposals`, {}).expect(404);
    await post(path, {}).expect(404);
    await authenticated(`${base}/receipts/${randomUUID()}`, owner, 'get').expect(404);
    expect(auth).not.toHaveBeenCalled();
    expect(require('@librechat/data-schemas').createHandoffStore).not.toHaveBeenCalled();
  } finally {
    auth.mockRestore();
    disabled = false;
  }
});

it.each([
  [
    'model specs become enforced',
    (config) => ({ ...config, modelSpecs: { enforce: true, list: [] } }),
  ],
  [
    'tool output protection is turned on',
    (config) => ({
      ...config,
      config: { ...config.config, outputProtection: { toolText: { pii: { enabled: true } } } },
    }),
  ],
])('fails closed on proposal and confirmation when %s', async (_name, apply) => {
  const { id, conversationId } = await seed();
  const { root, anchor, conversationId: source } = await seedSource();
  policy = apply;
  try {
    await post(`${base}/proposals`, {
      conversationId: source,
      anchor,
      lineage: [root, anchor],
      targetAgent: agentId,
      input: text,
    }).expect(403);
    await post(path, { id, input: text }).expect(403);
    expect(await read(id)).not.toHaveProperty('claim');
    expect(await copies(conversationId)).toBe(0);
    expect(providerRoutes).toHaveLength(0);
  } finally {
    policy = undefined;
  }
});

it('rechecks the exact target ACL before copying or exposing a receipt', async () => {
  const { id, conversationId } = await seed();
  await runAsSystem(() => mongoose.models.AclEntry.deleteOne({ resourceId: agent._id }));
  try {
    await post(path, { id, input: text }).expect(403);
    await authenticated(`${base}/receipts/${id}`, owner, 'get').expect(403);
    expect(await read(id)).not.toHaveProperty('claim');
    expect(await copies(conversationId)).toBe(0);
    expect(providerRoutes).toHaveLength(0);
  } finally {
    await runAsSystem(() =>
      mongoose.models.AclEntry.create({
        principalType: PrincipalType.USER,
        principalModel: PrincipalModel.USER,
        principalId: owner._id,
        resourceType: ResourceType.AGENT,
        resourceId: agent._id,
        permBits: PermissionBits.VIEW,
        tenantId: owner.tenantId,
      }),
    );
  }
});

it('rejects a source moved out of the authenticated owner tenant after proposal', async () => {
  const { id, conversationId } = await seed();
  await runAsSystem(() =>
    mongoose.models.Conversation.collection.updateOne(
      { conversationId },
      { $set: { tenantId: 'other-tenant' } },
    ),
  );
  await post(path, { id, input: text }).expect(403);
  await authenticated(`${base}/receipts/${id}`, owner, 'get').expect(403);
  expect(await read(id)).not.toHaveProperty('claim');
  expect(await copies(conversationId)).toBe(0);
  expect(providerRoutes).toHaveLength(0);
});

it('does not accept caller-controlled runtime or wake fields', async () => {
  const { id, conversationId } = await seed();
  await post(path, {
    id,
    input: text,
    agentTrigger: { version: 1 },
    codeWorkspaces: ['old'],
  }).expect(400);
  expect(await read(id)).not.toHaveProperty('claim');
  expect(await copies(conversationId)).toBe(0);
  expect(providerRoutes).toHaveLength(0);
});

it('admits one simultaneous confirmation and leaves inherited runtime behind', async () => {
  const { id, conversationId } = await seed(true);
  const results = await Promise.all([
    post(path, { id, input: text }),
    post(path, { id, input: text }),
  ]);
  const { fact } = await waitForSettlement(id);
  expect(results.filter(({ body }) => body.conversationId === fact.conversationId)).toHaveLength(1);
  expect(await copies(conversationId)).toBe(1);
  expect(calls).toHaveLength(1);
  const copy = await runAsSystem(() =>
    mongoose.models.Conversation.collection.findOne({
      conversationId: fact.conversationId,
    }),
  );
  expect(copy).not.toHaveProperty('agentEventBinding');
  expect(copy).not.toHaveProperty('agentEventActorEpoch');
  expect(copy).not.toHaveProperty('subagentThread');
});
