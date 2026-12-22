const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ChatGenerationChunk } = require('@langchain/core/outputs');
const { AIMessageChunk, HumanMessage } = require('@langchain/core/messages');
const { createModels, createMethods, CLIENT_MESSAGE_SELECT } = require('@librechat/data-schemas');
const { attachProviderItems } = require('@librechat/api');
const {
  Run,
  Providers,
  GraphEvents,
  FakeChatModel,
  getChatModelClass,
  createContentAggregator,
  formatAgentMessages,
} = require('@librechat/agents');

const USER_ID = new mongoose.Types.ObjectId().toString();
const TOKEN_COUNT = 777;
const has = (value, secret) => JSON.stringify(value).includes(secret);

const fixtures = {
  anthropic: {
    provider: Providers.ANTHROPIC,
    model: 'claude-sonnet-5',
    secret: 'anthropic-signed-thinking',
    chunks: [
      new AIMessageChunk({
        content: [
          { type: 'thinking', thinking: 'Summary.', signature: 'anthropic-signed-thinking' },
        ],
      }),
      new AIMessageChunk({ content: 'Anthropic answer.' }),
    ],
  },
  bedrock: {
    provider: Providers.BEDROCK,
    model: 'global.anthropic.claude-sonnet-5-v1:0',
    secret: 'bedrock-signed-thinking',
    chunks: [
      new AIMessageChunk({
        content: [
          {
            type: 'reasoning_content',
            reasoningText: { text: 'Summary.', signature: 'bedrock-signed-thinking' },
          },
        ],
      }),
      new AIMessageChunk({ content: 'Bedrock answer.' }),
    ],
  },
};

class ChunkModel extends FakeChatModel {
  constructor(chunks) {
    super({ responses: [''] });
    this.chunks = chunks;
  }

  async *_streamResponseChunks(_messages, _options, runManager) {
    for (const chunk of this.chunks) {
      const text = typeof chunk.content === 'string' ? chunk.content : '';
      yield new ChatGenerationChunk({ text, message: chunk });
      void runManager?.handleLLMNewToken(text);
    }
  }
}

const createReplayRun = (runId, agent, customHandlers) =>
  Run.create({
    runId,
    graphConfig: { type: 'standard', agents: [{ providerReasoningReplay: true, ...agent }] },
    returnContent: true,
    skipCleanup: true,
    customHandlers,
  });

describe('reasoning replay across the MongoDB boundary and signature fallback', () => {
  jest.setTimeout(60000);

  let mongoServer;
  let methods;
  let modelNames;
  const persisted = {};

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    const models = createModels(mongoose);
    modelNames = Object.keys(models);
    Object.assign(mongoose.models, models);
    methods = createMethods(mongoose);

    for (const [name, fixture] of Object.entries(fixtures)) {
      const { contentParts, aggregateContent } = createContentAggregator();
      const handlers = Object.fromEntries(
        [GraphEvents.ON_RUN_STEP, GraphEvents.ON_MESSAGE_DELTA, GraphEvents.ON_REASONING_DELTA].map(
          (event) => [event, { handle: (e, data) => aggregateContent({ event: e, data }) }],
        ),
      );
      const run = await createReplayRun(
        `replay-${name}`,
        {
          agentId: `agent-${name}`,
          provider: fixture.provider,
          clientOptions: { model: fixture.model, streamUsage: false },
          instructions: 'Answer.',
        },
        handlers,
      );
      run.Graph.overrideModel = new ChunkModel(fixture.chunks);
      await run.processStream(
        { messages: [new HumanMessage(`mock ${name}`)] },
        { configurable: { thread_id: `replay-${name}` }, streamMode: 'values', version: 'v2' },
      );

      const conversationId = uuidv4();
      const messageId = uuidv4();
      await methods.saveMessage(
        { userId: USER_ID },
        {
          messageId,
          conversationId,
          parentMessageId: uuidv4(),
          isCreatedByUser: false,
          sender: 'Agent',
          endpoint: 'agents',
          model: 'mock-agent',
          text: '',
          content: contentParts,
          tokenCount: TOKEN_COUNT,
        },
      );
      persisted[name] = { conversationId, messageId };
    }
  });

  afterAll(async () => {
    for (const col of Object.values(mongoose.connection.collections)) {
      await col.deleteMany({});
    }
    for (const name of modelNames ?? []) {
      delete mongoose.models[name];
    }
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
    await mongoServer?.stop();
  });

  async function reload(name) {
    const rows = await methods.getMessages(
      { user: USER_ID, conversationId: persisted[name].conversationId },
      '+providerItems',
    );
    return rows.map((row) => {
      const { content, messageId, text, isCreatedByUser } = attachProviderItems(row);
      return {
        role: isCreatedByUser ? 'user' : 'assistant',
        messageId,
        text,
        content: content ?? text,
      };
    });
  }

  test.each(Object.entries(fixtures))(
    'stores %s signed thinking server-only and replays only for matching provider and model',
    async (name, f) => {
      const { conversationId } = persisted[name];
      const [ordinary] = await methods.getMessages({ user: USER_ID, conversationId });
      const [clientRow] = await methods.getMessages(
        { user: USER_ID, conversationId },
        CLIENT_MESSAGE_SELECT,
      );
      expect(has(ordinary, f.secret)).toBe(false);
      expect(has(clientRow, f.secret)).toBe(false);

      const payload = await reload(name);
      const runFmt = (target) =>
        formatAgentMessages(
          payload,
          { 0: TOKEN_COUNT },
          undefined,
          undefined,
          target ? { replayProviderReasoning: target } : undefined,
        );
      const other = f.provider === Providers.ANTHROPIC ? Providers.BEDROCK : Providers.ANTHROPIC;
      expect(has(runFmt({ provider: f.provider, model: f.model }).messages, f.secret)).toBe(true);
      expect(has(runFmt(undefined).messages, f.secret)).toBe(false);
      expect(
        has(runFmt({ provider: f.provider, model: `${f.model}-other` }).messages, f.secret),
      ).toBe(false);
      expect(has(runFmt({ provider: other, model: f.model }).messages, f.secret)).toBe(false);
    },
  );

  test('does not replay signed thinking whose text was edited after persistence', async () => {
    const { conversationId, messageId } = persisted.anthropic;
    const [row] = await methods.getMessages({ user: USER_ID, conversationId }, '+providerItems');
    const edited = row.content.map((p) =>
      p.type === 'think' ? { ...p, think: `${p.think} (edited)` } : p,
    );
    await methods.updateMessage(USER_ID, { messageId, content: edited });
    try {
      const res = formatAgentMessages(await reload('anthropic'), undefined, undefined, undefined, {
        replayProviderReasoning: {
          provider: fixtures.anthropic.provider,
          model: fixtures.anthropic.model,
        },
      });
      expect(has(res.messages, fixtures.anthropic.secret)).toBe(false);
    } finally {
      await methods.updateMessage(USER_ID, { messageId, content: row.content });
    }
  });

  test('falls back cleanly on Bedrock signature rejection and enables Anthropic drop_block binding', async () => {
    const bedrockRun = await createReplayRun('bedrock-fallback', {
      agentId: 'agent-bedrock',
      provider: Providers.BEDROCK,
      clientOptions: {
        model: fixtures.bedrock.model,
        region: 'us-east-1',
        credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      },
    });
    const bedrockOpts = bedrockRun.Graph.agentContexts.get('agent-bedrock').clientOptions;
    expect(bedrockOpts.retryWithoutReasoningOnRejection).toBe(true);

    const formatted = formatAgentMessages(
      [
        ...(await reload('bedrock')),
        { role: 'user', messageId: 'u2', text: 'Next', content: 'Next' },
      ],
      undefined,
      undefined,
      undefined,
      {
        replayProviderReasoning: {
          provider: fixtures.bedrock.provider,
          model: fixtures.bedrock.model,
        },
      },
    );
    const seen = [];
    const BedrockModel = getChatModelClass(Providers.BEDROCK);
    const model = new BedrockModel({
      ...bedrockOpts,
      client: {
        send: jest.fn(async (cmd) => {
          seen.push(cmd.input);
          if (seen.length === 1) {
            const err = new Error('Invalid signature in reasoning_content block');
            err.name = 'ValidationException';
            throw err;
          }
          return {
            stream: (async function* () {
              yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'Recovered.' } } };
              yield { messageStop: { stopReason: 'end_turn' } };
            })(),
          };
        }),
      },
    });
    const out = [];
    for await (const chunk of model._streamResponseChunks(formatted.messages, {})) {
      out.push(chunk.text);
    }
    expect(seen).toHaveLength(2);
    expect(has(seen[0], fixtures.bedrock.secret)).toBe(true);
    expect(has(seen[1], fixtures.bedrock.secret)).toBe(false);
    expect(out.join('')).toBe('Recovered.');

    const anthropicRun = await createReplayRun('anthropic-binding', {
      agentId: 'agent-anthropic',
      provider: Providers.ANTHROPIC,
      clientOptions: {
        model: fixtures.anthropic.model,
        apiKey: 'test-key',
        thinking: { type: 'enabled', budget_tokens: 1024 },
      },
    });
    const anthropicOpts = anthropicRun.Graph.agentContexts.get('agent-anthropic').clientOptions;
    expect(anthropicOpts.dropMismatchedThinkingBlocks).toBe(true);
    const AnthropicModel = getChatModelClass(Providers.ANTHROPIC);
    expect(new AnthropicModel(anthropicOpts).invocationParams({}).thinking?.block_binding).toEqual({
      prefix_mismatch_behavior: 'drop_block',
    });
  });
});
