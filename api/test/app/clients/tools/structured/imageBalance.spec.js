const os = require('os');
const fs = require('fs/promises');
const path = require('path');
const sharp = require('sharp');
const mongoose = require('mongoose');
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

async function expectCost(amount) {
  const rows = await mongoose.models.Transaction.find({ user });
  expect(rows.reduce((sum, row) => sum - row.tokenValue, 0)).toBe(amount);
  expect(
    await mongoose.models.Balance.findOne({ user }).select('+reservedCredits').lean(),
  ).toMatchObject({
    tokenCredits: 1000000 - amount,
    reservedCredits: 0,
  });
}

it('records input and output usage for a stored image', async () => {
  const [, artifact] = await generate();
  expect(artifact.file_ids).toHaveLength(1);
  await expectCost(33842);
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
  const results = await Promise.all([generate(), generate()]);
  expect(orders).toEqual(['/v1/images/generations']);
  expect(results.flat()).toContainEqual(expect.stringMatching(/medium/));
});

it('settles an accepted order after the turn ends', async () => {
  const controller = new AbortController();
  const respond = answer;
  answer = (res) => {
    controller.abort();
    respond(res);
  };
  // The tool caller finishes before the background write. Observe the released balance.
  const client = mongoose.connection.getClient();
  const settled = Promise.withResolvers();
  async function check({ commandName }) {
    if (commandName !== 'update' && commandName !== 'findAndModify') return;
    if (await mongoose.models.Balance.exists({ user, reservedCredits: 0, tokenCredits: 966158 }))
      settled.resolve();
  }
  client.on('commandSucceeded', check);
  try {
    await expect(generate({}, controller.signal)).rejects.toThrow('Aborted');
    await settled.promise;
  } finally {
    client.off('commandSucceeded', check);
  }
  await expectCost(33842);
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
