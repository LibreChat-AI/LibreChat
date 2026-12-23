/**
 * Event runs (`POST /api/agents/v1/events`) execute through the chat route with a trigger
 * request, so their balance check is the one `BaseClient` makes before every chat turn. These
 * tests run that check against a real balance store.
 */
const mongoose = require('mongoose');
const { randomUUID } = require('node:crypto');
const { GraphEvents } = require('@librechat/agents');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { EModelEndpoint } = require('librechat-data-provider');
const { createModels, tenantStorage } = require('@librechat/data-schemas');
const AgentClient = require('../client');
const { ModelEndHandler } = require('../callbacks');
const db = require('~/models');
const { asTurn } = require('../../../../test/helpers/turn');

jest.mock('~/server/services/Config', () => ({ getMCPServerTools: jest.fn() }));
jest.mock('~/config', () => ({
  getMCPManager: () => ({ formatInstructionsForContext: async () => '' }),
}));

let mongo;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  createModels(mongoose);
  await mongoose.connect(mongo.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

/** An event run's client: the trigger request the events host sends the chat route. */
function eventRun({ userId, balance }) {
  const collectedUsage = [];
  const requests = [];
  const fetch = jest.fn(async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json({
      id: 'completion-event',
      object: 'chat.completion',
      created: 1,
      model: 'gpt-4o-mini',
      choices: [
        { index: 0, message: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' },
      ],
      usage: { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22 },
    });
  });
  const client = new AgentClient({
    req: {
      user: { id: userId },
      ...asTurn({ triggered: true }),
      body: { endpoint: EModelEndpoint.agents },
      config: {
        balance,
        memory: { disabled: true },
        endpoints: {
          agents: { askUserQuestion: { enabled: false }, toolApproval: { enabled: false } },
        },
      },
    },
    res: {},
    endpoint: EModelEndpoint.agents,
    maxContextTokens: 512,
    agent: {
      id: 'agent-event',
      endpoint: EModelEndpoint.openAI,
      provider: EModelEndpoint.openAI,
      maxContextTokens: 512,
      model_parameters: {
        model: 'gpt-4o-mini',
        apiKey: 'fixture',
        maxRetries: 0,
        configuration: { baseURL: 'https://event-balance.invalid/v1', fetch },
      },
      tools: [],
      summarization: { enabled: false },
    },
    contentParts: [],
    collectedUsage,
    artifactPromises: [],
    eventHandlers: { [GraphEvents.CHAT_MODEL_END]: new ModelEndHandler(collectedUsage) },
  });
  client.model = 'gpt-4o-mini';
  /** Writes the turn started, awaited so none outlives the test's database. */
  const writes = [];
  const send = async () => {
    const response = await client.sendMessage('A new event arrived', {
      user: userId,
      conversationId: randomUUID(),
      abortController: new AbortController(),
      getReqData: ({ userMessagePromise }) => {
        if (userMessagePromise) writes.push(userMessagePromise);
      },
    });
    if (response?.databasePromise) writes.push(response.databasePromise);
    return response;
  };
  const settled = () => Promise.allSettled(writes);
  return { send, requests, settled };
}

/** Credits the owner's in-flight runs hold right now. */
async function reserved(userId) {
  const record = await db.findBalanceByUser(userId, { includeReservedCredits: true });
  return record?.reservedCredits ?? 0;
}

describe('event runs and the owner balance', () => {
  it.each([
    ['refuses an event run from an empty balance before any model call', 0, { enabled: true }],
    ['runs an event from a funded balance', 1_000_000, { enabled: true }],
    ['runs an event when balances are off', 0, { enabled: false }],
  ])('%s', async (_case, tokenCredits, balance) => {
    const userId = new mongoose.Types.ObjectId().toString();
    await tenantStorage.run({ userId }, async () => {
      await mongoose.models.Balance.create({ user: userId, tokenCredits });
      const { send, requests, settled } = eventRun({ userId, balance });
      const refused = balance.enabled && tokenCredits === 0;

      if (refused) {
        await expect(send()).rejects.toThrow('token_balance');
        expect(requests).toHaveLength(0);
      } else {
        await send();
        expect(requests).toHaveLength(1);
      }
      await settled();
      expect(await reserved(userId)).toBe(0);
    });
  });
});
