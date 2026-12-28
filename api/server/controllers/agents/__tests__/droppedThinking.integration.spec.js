const { logger } = require('@librechat/data-schemas');
const { HumanMessage } = require('@langchain/core/messages');
const { Run, Providers, createContentAggregator } = require('@librechat/agents');
const { getDefaultHandlers } = require('~/server/controllers/agents/callbacks');

jest.mock('nanoid', () => ({
  nanoid: jest.fn(() => 'mock-nanoid'),
}));

jest.mock('~/server/services/Files/Citations', () => ({
  processFileCitations: jest.fn(),
}));

jest.mock('~/server/services/Files/Code/process', () => ({
  processCodeOutput: jest.fn(),
  runPreviewFinalize: jest.fn(),
}));

jest.mock('~/server/services/Files/process', () => ({
  saveBase64Image: jest.fn(),
}));

const MODEL = 'claude-opus-5-6';
const DROPPED_LOG = '[agents:thinking] Provider dropped thinking blocks from the request';

/** One streamed Claude response, as Anthropic sends it. */
function claudeResponse(inputTransformations) {
  const frames = [
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: MODEL,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0 },
        input_transformations: inputTransformations,
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 5 },
    },
    { type: 'message_stop' },
  ];
  return new Response(
    frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

async function runAgent(inputTransformations) {
  const { contentParts, aggregateContent } = createContentAggregator();
  const fetch = jest.fn(async () => claudeResponse(inputTransformations));
  const run = await Run.create({
    runId: 'dropped-thinking-run',
    graphConfig: {
      type: 'standard',
      agents: [
        {
          agentId: 'dropped-thinking-agent',
          provider: Providers.ANTHROPIC,
          clientOptions: {
            model: MODEL,
            apiKey: 'test',
            maxRetries: 0,
            clientOptions: { maxRetries: 0, fetch },
          },
          instructions: 'Answer.',
        },
      ],
    },
    returnContent: true,
    customHandlers: getDefaultHandlers({
      res: { headersSent: true, writableEnded: false, write: () => true },
      aggregateContent,
      toolEndCallback: () => {},
      collectedUsage: [],
    }),
  });
  await run.processStream(
    { messages: [new HumanMessage('Hello')] },
    { configurable: { thread_id: 'dropped-thinking' }, streamMode: 'values', version: 'v2' },
  );
  expect(fetch).toHaveBeenCalledTimes(1);
  return contentParts;
}

describe('dropped thinking reaches the server log', () => {
  let warn;

  beforeEach(() => {
    warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  const droppedLogs = () => warn.mock.calls.filter(([message]) => message === DROPPED_LOG);

  test('logs what Claude dropped, without any content', async () => {
    const contentParts = await runAgent([
      {
        type: 'thinking_dropped',
        path: 'messages.1.content.0',
        reason: 'prefix_binding_mismatch',
      },
    ]);

    expect(contentParts).toEqual([expect.objectContaining({ type: 'text', text: 'Hi' })]);
    expect(droppedLogs()).toEqual([
      [
        DROPPED_LOG,
        {
          model: MODEL,
          dropped: 1,
          reasons: ['prefix_binding_mismatch'],
          firstPath: 'messages.1.content.0',
          runId: 'dropped-thinking-run',
          agentId: 'dropped-thinking-agent',
        },
      ],
    ]);
  });

  test('logs nothing when Claude dropped nothing', async () => {
    await runAgent([]);
    expect(droppedLogs()).toEqual([]);
  });
});
