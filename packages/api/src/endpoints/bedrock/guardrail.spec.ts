import { AIMessage } from '@librechat/agents/langchain/messages';
import { Providers, getChatModelClass } from '@librechat/agents';
import { Constants, ContentTypes } from 'librechat-data-provider';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import type { ConverseStreamCommand, ConverseStreamOutput } from '@aws-sdk/client-bedrock-runtime';
import type { OutputTruncationSink } from '~/agents/truncation';
import { recordModelTruncation, settleOutputTruncation } from '~/agents/truncation';
import { withChildInterventions } from '~/agents/subagentDelivery';
import { providerBlockFields } from '~/agents/intervention';
import { orderHistory } from '~/messages/history';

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
    const blocked = JSON.stringify(sent.messages).includes('test topic');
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
  const user = {
    conversationId: 'c',
    messageId: 'u',
    parentMessageId: String(Constants.NO_PARENT),
    text: 'test topic',
    isCreatedByUser: true,
  };
  const sink: OutputTruncationSink = {};
  const output = await model.invoke(user.text);
  expect(output.response_metadata.messageStop).toEqual({ stopReason: 'guardrail_intervened' });
  recordModelTruncation(sink, output);
  const reply = {
    conversationId: 'c',
    messageId: 'a',
    parentMessageId: 'u',
    text: 'Unavailable',
    isCreatedByUser: false,
    ...settleOutputTruncation(sink, []),
    ...providerBlockFields(sink, user),
  };
  const next = { ...user, messageId: 'next', parentMessageId: 'a', text: 'Hello, how are you?' };
  const history = orderHistory({ purpose: 'load', messages: [user, reply], parentMessageId: 'a' });
  const messages = orderHistory({
    purpose: 'prompt',
    messages: [...history, next],
    parentMessageId: 'next',
  });
  let answer = '';
  for await (const chunk of await model.stream(
    messages.map((row) => ({
      role: row.isCreatedByUser ? 'user' : 'assistant',
      content: row.text,
    })),
  )) {
    answer += chunk.text;
  }
  expect(sent.guardrailConfig).toMatchObject(guardrailConfig);
  expect(sent.messages).toEqual([{ role: 'user', content: [{ text: next.text }] }]);
  expect(answer).toBe('Hi');
});

const question = {
  messageId: 'q',
  conversationId: 'c',
  parentMessageId: String(Constants.NO_PARENT),
  text: 'Question',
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
const blocked = { topicPolicy: { topics: [{ action: 'BLOCKED' }] } };
const outputTrace = { guardrail: { outputAssessments: { test: [blocked] } } };

function settle(response_metadata: Record<string, unknown>) {
  const sink: OutputTruncationSink = {};
  recordModelTruncation(sink, { content: answer.text, response_metadata });
  return { ...answer, ...providerBlockFields(sink, question) };
}

it.each([
  [{ stopReason: reason, trace: { guardrail: { inputAssessment: { test: blocked } } } }, []],
  [{ stopReason: reason }, []],
  [{ stopReason: reason, trace: outputTrace }, [question]],
  [{ messageStop: { stopReason: reason }, metadata: { trace: outputTrace } }, [question]],
  [{ promptFeedback: { blockReason: 'SAFETY' } }, []],
  [
    {
      stopReason: reason,
      trace: {
        guardrail: {
          outputAssessments: {
            test: [{ sensitiveInformationPolicy: { piiEntities: [{ action: 'ANONYMIZED' }] } }],
          },
        },
      },
    },
    [question, answer],
  ],
  [{ stopReason: 'end_turn', trace: outputTrace }, [question, answer]],
  [{ stopReason: 'timeout' }, [question, answer]],
  [{ finish_reason: 'content_filter' }, [question, answer]],
  [{ stop_reason: 'refusal' }, [question, answer]],
  [{}, [question, answer]],
] as const)('uses only explicit intervention evidence in %j', (metadata, expected) => {
  expect(
    orderHistory({
      purpose: 'prompt',
      messages: [question, settle(metadata)],
      parentMessageId: 'a',
    }),
  ).toEqual(expected);
});

it('preserves the visible branch, sends edits and regenerations, and walks consecutive blocks', () => {
  const reply = settle({ stopReason: reason });
  const second = { ...question, messageId: 'q2', parentMessageId: 'a' };
  const sibling = { ...answer, messageId: 'retry', text: 'Accepted' };
  const last = { ...reply, messageId: 'a2', parentMessageId: 'q2' };
  const rows = [question, reply, sibling, second, last];
  expect(orderHistory({ messages: rows, parentMessageId: 'a2' })).toEqual([
    question,
    reply,
    second,
    last,
  ]);
  expect(orderHistory({ purpose: 'prompt', messages: rows, parentMessageId: 'a2' })).toEqual([]);
  expect(orderHistory({ purpose: 'prompt', messages: rows, parentMessageId: 'q' })).toEqual([
    question,
  ]);
  expect(orderHistory({ purpose: 'prompt', messages: rows, parentMessageId: 'retry' })).toEqual([
    question,
    sibling,
  ]);
  const changed = { ...question, content: [{ type: ContentTypes.TEXT as const, text: 'Changed' }] };
  expect(
    orderHistory({ purpose: 'prompt', messages: [changed, reply], parentMessageId: 'a' }),
  ).toEqual([changed]);
  const edited = { ...question, text: 'Edited' };
  expect(
    orderHistory({ purpose: 'prompt', messages: [edited, reply], parentMessageId: 'a' }),
  ).toEqual([edited]);
});

it('keeps prior tool pairs together when a child is blocked before a handoff finishes', async () => {
  const sink: OutputTruncationSink = {};
  const adapter = withChildInterventions(sink);
  const child = new AIMessage({
    content: 'Unavailable',
    response_metadata: { stopReason: reason },
  });
  await adapter.complete?.(
    {
      signal: new AbortController().signal,
      resumed: false,
      memberAgentIds: ['child'],
      executionContext: { rootRunId: 'run', hookSessionId: 'session', depth: 1, ancestry: [] },
    },
    { messages: [child], content: child.text },
  );
  recordModelTruncation(
    sink,
    { response_metadata: { stopReason: 'end_turn' } },
    { langgraph_node: 'agent=next' },
  );
  const pair = {
    type: ContentTypes.TOOL_CALL as const,
    tool_call: { id: 'tool', name: 'lookup', args: '{}', output: 'result' },
  };
  const prior = { ...answer, content: [pair] };
  const prompt = { ...question, messageId: 'q2', parentMessageId: 'a' };
  const reply = {
    ...answer,
    messageId: 'a2',
    parentMessageId: 'q2',
    content: [pair],
    ...providerBlockFields(sink, prompt),
  };
  expect(
    orderHistory({
      purpose: 'prompt',
      messages: [question, prior, prompt, reply],
      parentMessageId: 'a2',
    }),
  ).toEqual([question, prior]);
});
