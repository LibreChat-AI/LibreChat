const os = require('os');
const fs = require('fs/promises');
const path = require('path');
const sharp = require('sharp');
const mongoose = require('mongoose');
const { channel } = require('node:diagnostics_channel');
const { createServer } = require('http');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels } = require('@librechat/data-schemas');
const createOpenAIImageTools = require('~/app/clients/tools/structured/OpenAIImageTools');
const { saveBase64Image } = require('~/server/services/Files/process');
const paths = require('~/config/paths');

const original = { ...process.env };
const output = paths.imageOutput;
const user = new mongoose.Types.ObjectId().toString();
const config = { balance: { enabled: true }, fileStrategy: 'local', paths };
let mongo, answer, png, orders;
const server = createServer((req, res) => {
  req.resume();
  orders.push(req.url);
  res.setHeader('content-type', 'application/json');
  answer(res);
});

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), {
    autoIndex: false,
    autoCreate: false,
    monitorCommands: true,
  });
  createModels(mongoose);
  await mongoose.models.Transaction.createCollection();
  paths.imageOutput = await fs.mkdtemp(path.join(os.tmpdir(), 'image-order-'));
  png = (
    await sharp({ create: { width: 16, height: 16, channels: 3, background: 'blue' } })
      .png()
      .toBuffer()
  ).toString('base64');
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.IMAGE_GEN_OAI_BASEURL = `http://127.0.0.1:${server.address().port}/v1`;
  process.env.IMAGE_GEN_OAI_API_KEY = 'test-deployment';
  delete process.env.IMAGE_GEN_OAI_AZURE_API_VERSION;
});

afterAll(async () => {
  process.env = original;
  server.close();
  await mongoose.disconnect();
  await mongo?.stop();
  if (paths.imageOutput !== output) await fs.rm(paths.imageOutput, { recursive: true });
  paths.imageOutput = output;
});

beforeEach(async () => {
  orders = [];
  delete config.endpoints;
  process.env.IMAGE_GEN_OAI_MODEL = 'gpt-image-1.5';
  await mongoose.models.Transaction.deleteMany({});
  await mongoose.models.Balance.deleteMany({});
  await mongoose.models.Balance.create({ user, tokenCredits: 1000000, reservedCredits: 0 });
  answer = (res) =>
    res.end(
      JSON.stringify({
        data: [{ b64_json: png }],
        usage: { input_tokens: 10, output_tokens: 1056 },
      }),
    );
});

function generate(options = {}, signal, fields) {
  const [create, edit] = createOpenAIImageTools({
    req: { user: { id: user }, config, body: {} },
    isAgent: true,
    saveBase64Image,
    ...fields,
  });
  const tool = options.image_ids ? edit : create;
  return tool.func({ prompt: 'A blue tile', ...options }, undefined, {
    signal,
    configurable: { thread_id: 'test' },
  });
}

async function expectCost(amount, recorded = amount) {
  const rows = await mongoose.models.Transaction.find({ user });
  expect(rows.reduce((sum, row) => sum - row.tokenValue, 0)).toBe(recorded);
  expect(
    await mongoose.models.Balance.findOne({ user }).select('+reservedCredits').lean(),
  ).toMatchObject({
    tokenCredits: 1000000 - amount,
    reservedCredits: 0,
  });
}

it.each([
  ['gpt-image-1.5', 33842],
  ['gpt-image-1', 42290],
])('records input and output usage for a stored %s image', async (model, cost) => {
  process.env.IMAGE_GEN_OAI_MODEL = model;
  const [, artifact] = await generate();
  expect(artifact.file_ids).toHaveLength(1);
  await expectCost(cost);
});

it('uses a gateway total for an edit of a stored picture', async () => {
  const [, source] = await generate();
  answer = (res) => {
    res.setHeader('x-litellm-response-cost', '0.045');
    res.end(JSON.stringify({ data: [{ b64_json: png }] }));
  };
  const [, edited] = await generate({ image_ids: source.file_ids });
  expect(edited.file_ids).toHaveLength(1);
  expect(orders).toEqual(['/v1/images/generations', '/v1/images/edits']);
  await expectCost(33842 + 45000);
});

it('prices each returned picture at its reported tier when usage is empty', async () => {
  answer = (res) =>
    res.end(
      JSON.stringify({
        data: Array(2).fill({ b64_json: png }),
        quality: 'medium',
        size: '1024x1024',
        usage: { prompt_tokens: 0, completion_tokens: 0 },
      }),
    );
  const [, artifact] = await generate({ n: 2 });
  expect(artifact.file_ids).toHaveLength(2);
  await expectCost(68000);
});

it('admits only one of two orders that need the same credits', async () => {
  await mongoose.models.Balance.updateOne({ user }, { tokenCredits: 260000 });
  // A finished order frees credits for the next, so the first stays open until the other is decided.
  const reply = answer;
  const decided = Promise.withResolvers();
  answer = (res) => {
    if (orders.length > 1) decided.resolve();
    decided.promise.then(() => reply(res));
  };
  const pending = [generate(), generate()];
  Promise.race(pending).then(decided.resolve, decided.resolve);
  const results = await Promise.all(pending);
  expect(orders).toEqual(['/v1/images/generations']);
  expect(results.flat()).toContainEqual(expect.stringMatching(/medium/));
});

async function finishOrder({ reply, options = {}, controller = new AbortController() }) {
  if (reply) {
    answer = (res) => {
      controller.abort();
      reply(res);
    };
  }
  // The tool caller finishes before the background write. Observe the released balance.
  const client = mongoose.connection.getClient();
  const settled = Promise.withResolvers();
  async function check({ commandName }) {
    if (commandName !== 'update' && commandName !== 'findAndModify') return;
    if (await mongoose.models.Balance.exists({ user, reservedCredits: 0 })) settled.resolve();
  }
  client.on('commandSucceeded', check);
  try {
    await expect(generate(options, controller.signal)).rejects.toThrow('Aborted');
    await settled.promise;
  } finally {
    client.off('commandSucceeded', check);
  }
}

it('settles an accepted order after the turn ends', async () => {
  await finishOrder({ reply: answer });
  await expectCost(33842);
  expect(orders).toEqual(['/v1/images/generations']);
});

it('records one estimate for an accepted order with no reply', async () => {
  await finishOrder({ reply: (res) => res.destroy() });
  await expectCost(200055);
  expect(orders).toEqual(['/v1/images/generations']);
});

async function finishOnRefusal(options, first) {
  const local = createServer((req, res) => {
    orders.push(req.url);
    local.close();
    first(res);
  });
  await new Promise((resolve) => local.listen(0, '127.0.0.1', resolve));
  const { port } = local.address();
  if (!first) await new Promise((resolve) => local.close(resolve));
  const controller = new AbortController();
  const sockets = channel('net.client.socket');
  const observe = ({ socket }) =>
    socket.once('connectionAttemptFailed', (_, target) => {
      if (target !== port) return;
      if (first) setImmediate(() => controller.abort());
      else controller.abort();
    });
  const url = process.env.IMAGE_GEN_OAI_BASEURL;
  process.env.IMAGE_GEN_OAI_BASEURL = `http://127.0.0.1:${port}/v1`;
  sockets.subscribe(observe);
  try {
    await finishOrder({ options, controller });
  } finally {
    sockets.unsubscribe(observe);
    if (local.listening) local.close();
    process.env.IMAGE_GEN_OAI_BASEURL = url;
  }
}

it.each(['create', 'edit'])('releases the %s hold when the connection is refused', async (kind) => {
  const [, source] = await generate();
  await finishOnRefusal(kind === 'edit' ? { image_ids: source.file_ids } : {});
  expect(orders).toEqual(['/v1/images/generations']);
  await expectCost(33842);
});

it('preserves one unanswered order across a refused retry', async () => {
  await finishOnRefusal({}, (res) => res.destroy());
  await expectCost(200055);
  expect(orders).toEqual(['/v1/images/generations']);
});

it('limits a gateway total to available credits for a deployment alias', async () => {
  process.env.IMAGE_GEN_OAI_MODEL = 'custom';
  const reply = answer;
  answer = (res) => {
    res.setHeader('x-litellm-response-cost', '2');
    reply(res);
  };
  await generate();
  await expectCost(1000000);
  expect((await generate())[0]).toMatch(/Insufficient balance/);
  expect(orders).toEqual(['/v1/images/generations']);
});

it('matches a shared endpoint by its configured address and key', async () => {
  const baseURL = '${IMAGE_GEN_OAI_BASEURL}';
  config.endpoints = {
    custom: [
      {
        baseURL,
        apiKey: 'other',
        tokenConfig: { 'gpt-image-1.5': { prompt: 2, completion: 3, context: 1 } },
      },
      {
        baseURL,
        apiKey: '${IMAGE_GEN_OAI_API_KEY}',
        tokenConfig: { 'gpt-image-1.5': { prompt: 1, completion: 2, context: 1 } },
      },
    ],
  };
  const [, artifact] = await generate();
  expect(artifact.file_ids).toHaveLength(1);
  await expectCost(2122);
});

it('settles the requested share of a reported total above the estimate', async () => {
  answer = (res) => {
    res.setHeader('x-litellm-response-cost', '0.66');
    res.end(JSON.stringify({ data: Array(3).fill({ b64_json: png }) }));
  };
  const [, artifact] = await generate();
  expect(artifact.file_ids).toHaveLength(1);
  await expectCost(220000);
});

it('settles the original hold when additional credits cannot be reserved', async () => {
  const collMod = mongoose.models.Balance.collection.name;
  await mongoose.connection.db.command({ collMod, validator: { reservedCredits: { $lte: 9055 } } });
  try {
    const [, artifact] = await generate({ quality: 'low', size: '1024x1024' });
    expect(artifact.file_ids).toHaveLength(1);
    await expectCost(9055);
  } finally {
    await mongoose.connection.db.command({ collMod, validator: {} });
  }
});

it.each([
  ['Transaction', { user: { $exists: false } }, 0],
  ['Balance', { tokenCredits: 1000000 }, 33842],
])('delivers the stored picture when the %s write fails', async (model, validator, recorded) => {
  const collMod = mongoose.models[model].collection.name;
  await mongoose.connection.db.command({ collMod, validator });
  try {
    const [, artifact] = await generate();
    expect(artifact.file_ids).toHaveLength(1);
    await expectCost(0, recorded);
  } finally {
    await mongoose.connection.db.command({ collMod, validator: {} });
  }
});

it('releases the hold on a content filter response', async () => {
  answer = (res) => {
    res.statusCode = 400;
    res.end(JSON.stringify({ error: { code: 'contentFilter' } }));
  };
  const [, artifact] = await generate();
  expect(artifact.file_ids).toBeUndefined();
  await expectCost(0);
});

it.each([{ IMAGE_GEN_OAI_API_KEY: 'personal' }, { agentKey: true }, { model: 'deployment' }])(
  'returns the image without a debit for %j',
  async ({ model, ...fields }) => {
    if (model) process.env.IMAGE_GEN_OAI_MODEL = model;
    const [, artifact] = await generate({}, undefined, fields);
    expect(artifact.file_ids).toHaveLength(1);
    await expectCost(0);
  },
);
