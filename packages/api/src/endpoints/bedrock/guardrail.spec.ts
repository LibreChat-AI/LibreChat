import { Constants } from 'librechat-data-provider';
import { Providers, getChatModelClass } from '@librechat/agents';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import type { ConverseStreamCommand, ConverseStreamOutput } from '@aws-sdk/client-bedrock-runtime';
import type { OutputTruncationSink } from '~/agents/truncation';
import { recordModelTruncation } from '~/agents/truncation';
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
