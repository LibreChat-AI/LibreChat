const http = require('node:http');
const { randomUUID } = require('node:crypto');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const passport = require('passport');
const jwt = require('jsonwebtoken');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { Constants, EModelEndpoint } = require('librechat-data-provider');
const {
  createSessionHandoff,
  createStreamServices,
  GenerationJobManager,
  ErrorController,
} = require('@librechat/api');
const {
  createModels,
  createHandoffStore,
  runAsSystem,
  logger,
} = require('@librechat/data-schemas');

jest.unmock('~/config');

const endpoint = EModelEndpoint.agents;
const model = 'gpt-4o-mini';
const agentId = 'agent_handoff_integration';
const text = 'Continue the approved branch.';
const path = '/test/session-handoff';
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

/** Only the test bridge below is synthetic; no production HTTP route is installed. */
beforeAll(async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    BAN_VIOLATIONS: 'false',
    CONFIG_PATH: `${__dirname}/missing-librechat.yaml`,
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
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  db = require('~/models');
  const { createMCPServersRegistry, createMCPManager } = require('~/config');
  createMCPServersRegistry(mongoose);
  mcp = await createMCPManager({});
  const {
    requireJwtAuth,
    strictConfigMiddleware,
    buildEndpointOption,
  } = require('~/server/middleware');
  const { forkConversationWithAnchor, readForkTranscript } = require('~/server/utils/import/fork');
  const { initializeClient } = require('~/server/services/Endpoints/agents');
  const controller = require('~/server/controllers/agents/request');
  store = await createHandoffStore(mongoose.connection.db);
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
    await mongoose.models.Agent.create({
      id: agentId,
      author: owner._id,
      name: 'Target',
      provider: EModelEndpoint.openAI,
      model,
      tenantId: owner.tenantId,
    });
  });
  GenerationJobManager.configure({ ...createStreamServices(), cleanupOnComplete: false });
  GenerationJobManager.initialize();
  const handoff = createSessionHandoff({
    store: {
      ...store,
      async record(...args) {
        const recorded = await store.record(...args);
        if (recorded && failure === 'record') throw new Error('Lost copy receipt acknowledgment');
        return recorded;
      },
      async bind(...args) {
        const bound = await store.bind(...args);
        if (bound && failure === 'bind') throw new Error('Lost admission acknowledgment');
        return bound;
      },
    },
    async authorize(scope, intent) {
      const [source, agent] = await Promise.all([
        db.getConvo(scope.userId, intent.selection.conversationId, { omitMessages: true }),
        db.getAgentWithVersionCount({ id: intent.targetAgent }),
      ]);
      return source?.tenantId === scope.tenantId && agent?.author?.toString() === scope.userId
        ? {}
        : false;
    },
    fork: forkConversationWithAnchor,
    logger,
  });

  const scope = ({ user }) => ({ userId: user.id, tenantId: user.tenantId });
  passport.use(require('~/strategies/jwtStrategy')());
  app = express();
  app.use(express.json(), passport.initialize(), requireJwtAuth, strictConfigMiddleware);
  app.post(`${path}/seed`, async (req, res) => {
    const { conversationId, anchor, root } = req.body;
    const transcript = await readForkTranscript({
      requestUserId: req.user.id,
      originalConvoId: conversationId,
      targetMessageId: anchor,
      expectedLineage: [root, anchor],
      sourceTenantId: req.user.tenantId,
    });
    if (transcript == null) return res.sendStatus(403);
    res.json(
      await handoff.issue(scope(req), {
        selection: { conversationId, anchor, lineage: [root, anchor], transcript },
        targetAgent: agentId,
        input: text,
        expiresAt: new Date(Date.now() + 60_000),
      }),
    );
  });
  app.post(
    path,
    async (req, res, next) => {
      const { id, input } = req.body;
      const prepared = await handoff.prepare(scope(req), id, input);
      if (prepared.status === 'denied') return res.sendStatus(403);
      if (prepared.status === 'unconfirmed') return res.sendStatus(409);
      if (!prepared.admission)
        return res.status(200).json({ copied: prepared.fact.conversationId });
      req.body = {
        endpoint,
        agent_id: agentId,
        conversationId: prepared.fact.conversationId,
        parentMessageId: prepared.fact.anchor.messageId,
        clientRequestId: id,
        messageId: randomUUID(),
        text: input,
      };
      res.locals.admission = prepared.admission;
      next();
    },
    buildEndpointOption,
    async (req, res, next) => {
      await controller(req, res, next, initializeClient, null, res.locals.admission);
    },
  );
  app.use(ErrorController);
}, 120_000);

afterAll(async () => {
  if (app) await GenerationJobManager.destroy();
  await mcp?.disconnectAppServers();
  await mongoose.disconnect();
  await mongo?.stop();
  if (provider) await new Promise((resolve) => provider.close(resolve));
  jest.restoreAllMocks();
});

function post(url, body, user = owner) {
  return request(app)
    .post(url)
    .set('Authorization', `Bearer ${jwt.sign({ id: user.id }, process.env.JWT_SECRET)}`)
    .send(body);
}

async function seedSource(answer = 'Source answer') {
  const conversationId = randomUUID();
  const root = randomUUID();
  const anchor = randomUUID();
  const scope = { user: owner.id, tenantId: owner.tenantId, conversationId, endpoint };
  await runAsSystem(async () => {
    await mongoose.models.Conversation.create({
      ...scope,
      agent_id: agentId,
      title: conversationId,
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

async function seed() {
  const { conversationId, root, anchor } = await seedSource();
  const { body } = await post(`${path}/seed`, { conversationId, root, anchor }).expect(200);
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
  await post(path, { id, input: text }).expect(403);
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

it('refuses to issue an approval for a partial or oversized snapshot', async () => {
  const source = await seedSource('x'.repeat(512 * 1024));
  await post(`${path}/seed`, source).expect(403);
  expect(await copies(source.conversationId)).toBe(0);
  expect(providerRoutes).toHaveLength(0);
});
