import { Constants, ContentTypes } from 'librechat-data-provider';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { Providers, getChatModelClass, formatAgentMessages } from '@librechat/agents';
import type { ConverseStreamCommand, ConverseStreamOutput } from '@aws-sdk/client-bedrock-runtime';
import type { OutputTruncationSink } from '~/agents/truncation';
import { createTruncationSink, recordModelTruncation } from '~/agents/truncation';
import { loadForegroundResponseHistory } from '~/agents/responses/foreground';
import { resolveCheckpointMessage } from '~/agents/compaction';
import { providerBlockFields } from '~/agents/intervention';
import { orderHistory } from '~/messages/history';

const question = {
  messageId: 'q',
  conversationId: 'c',
  parentMessageId: String(Constants.NO_PARENT),
  text: 'test topic',
  isCreatedByUser: true,
};
const answer = {
  ...question,
  messageId: 'a',
  parentMessageId: 'q',
  isCreatedByUser: false,
  text: 'Unavailable',
};
const reason = 'guardrail_intervened';

it('continues a chat after a Bedrock intervention while checking the entire next request', async () => {
  const client = new BedrockRuntimeClient({
    region: 'us-west-2',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  });
  const guardrailConfig = { guardrailIdentifier: 'test', guardrailVersion: '1' };
  const Chat = getChatModelClass(Providers.BEDROCK);
  const model = new Chat({
    model: 'anthropic.claude-v2',
    streaming: true,
    region: 'us-west-2',
    client,
    guardrailConfig,
  });
  let sent: ConverseStreamCommand['input'] = { modelId: undefined };
  jest.spyOn(client, 'send').mockImplementation(async (command) => {
    sent = (command as ConverseStreamCommand).input;
    const blocked = JSON.stringify(sent.messages).includes(question.text);
    async function* events(): AsyncGenerator<ConverseStreamOutput> {
      yield { messageStart: { role: 'assistant' } };
      yield {
        contentBlockDelta: {
          contentBlockIndex: 0,
          delta: { text: blocked ? 'Unavailable' : 'Hi' },
        },
      };
      yield { contentBlockStop: { contentBlockIndex: 0 } };
      yield { messageStop: { stopReason: blocked ? 'guardrail_intervened' : 'end_turn' } };
    }
    return { stream: events(), $metadata: {} };
  });
  const sink: OutputTruncationSink = {};
  const output = await model.invoke(question.text);
  expect(output.response_metadata.messageStop).toEqual({ stopReason: 'guardrail_intervened' });
  recordModelTruncation(sink, output);
  const reply = { ...answer, ...providerBlockFields(sink) };
  const next = {
    ...question,
    messageId: 'next',
    parentMessageId: 'a',
    text: 'Hello, how are you?',
  };
  const history = orderHistory({
    purpose: 'load',
    messages: [question, reply],
    parentMessageId: 'a',
  });
  const messages = orderHistory({
    purpose: 'prompt',
    messages: [...history, next],
    parentMessageId: 'next',
  });
  let result = '';
  for await (const chunk of await model.stream(
    messages.map((row) => ({
      role: row.isCreatedByUser ? 'user' : 'assistant',
      content: row.text,
    })),
  )) {
    result += chunk.text;
  }
  expect(sent.guardrailConfig).toMatchObject(guardrailConfig);
  expect(sent.messages).toEqual([{ role: 'user', content: [{ text: next.text }] }]);
  expect(result).toBe('Hi');
});

const blocked = { topicPolicy: { topics: [{ action: 'BLOCKED' }] } };
const outputTrace = { guardrail: { outputAssessments: { test: [blocked] } } };

const masked = { sensitiveInformationPolicy: { piiEntities: [{ action: 'ANONYMIZED' }] } };
const streamed = { messageStop: { stopReason: reason } };
it.each([
  [{ stopReason: reason, trace: { guardrail: { inputAssessment: { test: blocked } } } }, 'input'],
  [{ stopReason: reason, trace: outputTrace }, 'output'],
  [{ ...streamed, metadata: { trace: outputTrace } }, 'output'],
  [
    { stopReason: reason, trace: { guardrail: { outputAssessments: { test: [masked] } } } },
    undefined,
  ],
  [{ promptFeedback: { blockReason: 'SAFETY' } }, 'input'],
  [{ stopReason: 'end_turn', trace: outputTrace }, undefined],
  [{ stopReason: 'timeout' }, undefined],
  [{ finish_reason: 'content_filter' }, undefined],
  [{ stop_reason: 'refusal' }, undefined],
] as const)('uses only explicit intervention evidence in %j', (response_metadata, expected) => {
  const sink: OutputTruncationSink = {};
  recordModelTruncation(sink, { content: answer.text, response_metadata });
  expect(sink.intervention).toBe(expected);
});

it('preserves the visible branch and checks a saved edit only on resubmission', () => {
  const edited = { ...question, text: 'Edited' };
  const reply = { ...answer, providerBlock: 'input' };
  const sibling = { ...answer, messageId: 'retry', text: 'Accepted' };
  const second = { ...question, messageId: 'q2', parentMessageId: 'a' };
  const last = { ...reply, messageId: 'a2', parentMessageId: 'q2' };
  const messages = [edited, reply, sibling, second, last];
  const prompt = (parentMessageId: string) =>
    orderHistory({ purpose: 'prompt', messages, parentMessageId });
  expect(orderHistory({ messages, parentMessageId: 'a2' })).toEqual([edited, reply, second, last]);
  expect(prompt('a2')).toEqual([]);
  expect(prompt('q')).toEqual([edited]);
  expect(prompt('retry')).toEqual([edited, sibling]);
  expect(orderHistory({ purpose: 'load', replay: true, messages, parentMessageId: 'a' })).toEqual([
    edited,
    answer,
  ]);
});

it.each([
  [5, 'sync', undefined],
  [0, 'sync', 'input'],
  [5, 'async', 'output'],
] as const)(
  'handles %i generated tokens in %s mode without trace',
  (output_tokens, streamProcessingMode, expected) => {
    const sink: OutputTruncationSink = { streamProcessingMode };
    recordModelTruncation(sink, {
      response_metadata: streamed,
      usage_metadata: { output_tokens },
    });
    expect(sink.intervention).toBe(expected);
  },
);

it('keeps a saved summary from an earlier skipped caller-tool reply in both history walks', async () => {
  const root = String(Constants.NO_PARENT);
  const summary = {
    type: ContentTypes.SUMMARY,
    content: [{ type: ContentTypes.TEXT, text: 'SUMMARY' }],
    tokenCount: 3,
    boundary: { messageId: 'm1', contentIndex: 0 },
  };
  const call = {
    type: ContentTypes.TOOL_CALL,
    tool_call: {
      id: 'c1',
      name: 'lookup',
      args: '{}',
      type: ContentTypes.TOOL_CALL,
      clientToolCall: true,
    },
  };
  const rounds = [
    { ...question, messageId: 'm0', parentMessageId: root, text: 'old 0' },
    { ...answer, messageId: 'm1', parentMessageId: 'm0', text: 'old 1' },
    {
      ...question,
      messageId: 'u1',
      parentMessageId: 'm1',
      text: 'look up',
      isUserSubmitted: true,
      metadata: { responseInputRole: 'user' },
    },
    {
      ...answer,
      messageId: 'r1',
      parentMessageId: 'u1',
      text: '',
      content: [summary, { type: ContentTypes.TEXT, text: 'Looking' }, call],
    },
    {
      ...answer,
      messageId: 't1',
      parentMessageId: 'r1',
      text: '',
      isUserSubmitted: true,
      metadata: {
        responseInputRole: 'assistant',
        responseClientToolOrigin: { responseId: 'r1', callIds: ['c1'] },
      },
      content: [
        {
          type: ContentTypes.TOOL_CALL,
          tool_call: { ...call.tool_call, clientToolCall: undefined, output: 'result' },
        },
      ],
    },
    {
      ...answer,
      messageId: 'r2',
      parentMessageId: 't1',
      text: 'Unavailable',
      providerBlock: 'input',
    },
  ];
  const next = { ...question, messageId: 'n', parentMessageId: 'r2', text: 'next' };
  const loaded = orderHistory({
    purpose: 'load',
    messages: [...rounds, next] as never,
    parentMessageId: 'n',
  });
  const appPrompt = orderHistory({
    purpose: 'prompt',
    messages: loaded as never,
    parentMessageId: 'n',
  });
  const appFormatted = formatAgentMessages(
    appPrompt.map((row) => ({
      role: row.isCreatedByUser ? 'user' : 'assistant',
      content: row.content?.length ? row.content : row.text,
    })) as never,
  );
  expect((appFormatted as { summary?: { text?: string } }).summary?.text).toBe('SUMMARY');
  expect(JSON.stringify(appFormatted.messages.map((m) => m.content))).not.toContain('old 0');
  expect(JSON.stringify(appPrompt)).not.toContain('Looking');

  const checkpoint = orderHistory({
    purpose: 'load',
    messages: rounds as never,
    parentMessageId: 'r2',
    checkpointFor: resolveCheckpointMessage as never,
  });
  expect(checkpoint.map((row) => row.messageId)).toEqual(['r1', 'r2']);

  const apiHistory = await loadForegroundResponseHistory(
    { conversationId: 'c', userId: 'u', previousResponseId: 'r2', ownBranch: true },
    { getMessages: async () => structuredClone(rounds) as never },
  );
  const apiFormatted = formatAgentMessages(
    apiHistory.map((row) => ({
      role: row.isCreatedByUser ? 'user' : 'assistant',
      content: row.content?.length ? row.content : row.text,
    })) as never,
  );
  expect((apiFormatted as { summary?: { text?: string } }).summary?.text).toBe('SUMMARY');
  expect(JSON.stringify(apiFormatted.messages.map((m) => m.content))).not.toContain('old 0');
  expect(JSON.stringify(apiHistory)).not.toContain('Looking');
});

it('keeps finished caller exchanges while leaving out the stopped turn and its tool pair', async () => {
  const root = String(Constants.NO_PARENT);
  const plainExchange = [
    {
      ...question,
      messageId: 'u0',
      parentMessageId: root,
      text: 'My name is Ada',
      isUserSubmitted: true,
      sender: 'user',
    },
    {
      ...answer,
      messageId: 'a0',
      parentMessageId: 'u0',
      text: 'Hello Ada',
      isUserSubmitted: true,
      sender: 'assistant',
      content: [{ type: ContentTypes.TEXT, text: 'Hello Ada' }],
    },
    {
      ...question,
      messageId: 'u1',
      parentMessageId: 'a0',
      text: 'new question',
      isUserSubmitted: true,
      sender: 'user',
    },
    {
      ...answer,
      messageId: 'r1',
      parentMessageId: 'u1',
      text: 'Unavailable',
      sender: 'Assistant',
      providerBlock: 'input',
    },
  ];
  expect(
    orderHistory({
      purpose: 'prompt',
      messages: plainExchange as never,
      parentMessageId: 'r1',
    }).map((row) => row.messageId),
  ).toEqual(['u0', 'a0']);
  expect(
    (
      await loadForegroundResponseHistory(
        { conversationId: 'c', userId: 'u', previousResponseId: 'r1', ownBranch: true },
        { getMessages: async () => structuredClone(plainExchange) as never },
      )
    ).map((row) => row.messageId),
  ).toEqual(['u0', 'a0']);

  const withToolCall = [
    ...plainExchange.slice(0, 3),
    {
      ...answer,
      messageId: 'tc',
      parentMessageId: 'u1',
      text: '',
      isUserSubmitted: true,
      sender: 'assistant',
      content: [
        { type: ContentTypes.TOOL_CALL, tool_call: { id: 'c1', name: 'lookup', args: '{}' } },
      ],
    },
    {
      ...answer,
      messageId: 'tr',
      parentMessageId: 'tc',
      text: 'tool result',
      isUserSubmitted: true,
      sender: 'tool',
      content: [{ type: ContentTypes.TEXT, text: 'tool result' }],
    },
    {
      ...answer,
      messageId: 'r2',
      parentMessageId: 'tr',
      text: 'Unavailable',
      sender: 'Assistant',
      providerBlock: 'input',
    },
  ];
  expect(
    orderHistory({ purpose: 'prompt', messages: withToolCall as never, parentMessageId: 'r2' }).map(
      (row) => row.messageId,
    ),
  ).toEqual(['u0', 'a0']);
  expect(
    (
      await loadForegroundResponseHistory(
        { conversationId: 'c', userId: 'u', previousResponseId: 'r2', ownBranch: true },
        { getMessages: async () => structuredClone(withToolCall) as never },
      )
    ).map((row) => row.messageId),
  ).toEqual(['u0', 'a0']);
});

it('builds the guardrail sink from config and publishes updates through the injected job updater', async () => {
  const updateMetadata = jest.fn().mockResolvedValue(undefined);
  const sink = createTruncationSink({
    appConfig: { endpoints: { bedrock: { guardrailConfig: { streamProcessingMode: 'async' } } } },
    streamId: 'stream-1',
    jobCreatedAt: 1234,
    jobUpdater: { updateMetadata },
  });
  await recordModelTruncation(sink, {
    response_metadata: streamed,
    usage_metadata: { output_tokens: 5 },
  });
  expect(sink.intervention).toBe('output');
  expect(updateMetadata).toHaveBeenCalledWith('stream-1', { providerBlock: 'output' }, 1234);

  await recordModelTruncation(sink, {
    response_metadata: streamed,
    usage_metadata: { output_tokens: 0 },
  });
  expect(sink.intervention).toBe('input');
  expect(updateMetadata).toHaveBeenLastCalledWith('stream-1', { providerBlock: 'input' }, 1234);

  const withoutStream = createTruncationSink({
    intervention: 'output',
    jobUpdater: { updateMetadata },
  });
  expect(withoutStream.intervention).toBe('output');
  expect(withoutStream.publishBlock).toBeUndefined();
});
