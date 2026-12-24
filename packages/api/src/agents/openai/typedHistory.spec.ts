import { initializeModel, Providers } from '@librechat/agents';
import type { ChatMessage } from './types';
import {
  buildNonStreamingResponse,
  convertMessages,
  mergeLeadingSystemMessages,
  validateRequest,
} from './service';
import { extractMessageContent, snapshotExternalMessages } from '~/protection/adapters/messages';
import { prepareOpenAIRunPrompt } from '../remote/prompt';

const typed = [
  { role: 'developer', content: [{ type: 'text', text: 'Use precise language.' }] },
  { role: 'user', content: [{ type: 'text', text: 'Initial question' }] },
  { role: 'assistant', content: [{ type: 'refusal', refusal: 'I cannot fulfill that request.' }] },
  {
    role: 'assistant',
    content: [{ type: 'text', text: 'Checking.' }],
    tool_calls: [
      {
        id: 'call_one',
        type: 'function',
        function: { name: 'lookup', arguments: '{"key":"value"}' },
      },
    ],
  },
  { role: 'tool', tool_call_id: 'call_one', content: [{ type: 'text', text: 'The result.' }] },
  { role: 'user', content: [{ type: 'text', text: 'Continue.' }] },
] satisfies ChatMessage[];

it.each([Providers.OPENAI, Providers.ANTHROPIC])(
  'preserves the visible typed historical turns in the real %s serializer',
  async (provider) => {
    expect(validateRequest({ model: 'agent', messages: typed })).toMatchObject({ valid: true });
    expect(mergeLeadingSystemMessages(convertMessages(typed)).instructions).toBe(
      'Use precise language.',
    );
    const primaryConfig = { id: 'agent', endpoint: provider, historicalToolNames: ['lookup'] };
    const prompt = prepareOpenAIRunPrompt({
      messages: typed,
      primaryConfig,
      handoffAgents: [],
    });
    const wire: unknown[] = [];
    const fetch = jest.fn(async (_url: unknown, options?: RequestInit) => {
      wire.push(JSON.parse(String(options?.body)));
      return Response.json(
        provider === Providers.OPENAI
          ? {
              id: 'chat_fixture',
              created: 1,
              model: 'gpt-fixture',
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: 'done' },
                  finish_reason: 'stop',
                },
              ],
            }
          : {
              type: 'message',
              id: 'msg_fixture',
              model: 'claude-fixture',
              role: 'assistant',
              content: [{ type: 'text', text: 'done' }],
              stop_reason: 'end_turn',
              stop_sequence: null,
              usage: { input_tokens: 1, output_tokens: 1 },
            },
      );
    });
    const connection = { baseURL: 'https://fixture.invalid', fetch };
    const model = initializeModel({
      provider,
      clientOptions: {
        apiKey: 'fixture-key',
        model: provider === Providers.OPENAI ? 'gpt-fixture' : 'claude-fixture',
        streaming: false,
        ...(provider === Providers.OPENAI
          ? { configuration: connection }
          : { clientOptions: connection }),
      },
    });
    await model.invoke(prompt.formattedMessages);
    const payload = wire[0] as { messages: { role: string; content: unknown }[] };
    for (const phrase of [
      'Initial question',
      'I cannot fulfill that request.',
      'Checking.',
      'call_one',
      'lookup',
      'value',
      'The result.',
      'Continue.',
    ])
      expect(JSON.stringify(payload.messages)).toContain(phrase);
    expect(
      payload.messages.find((item) =>
        JSON.stringify(item).includes('I cannot fulfill that request.'),
      )?.role,
    ).toBe('assistant');
  },
);

it('admits valid content and returns validation errors for malformed typed parts', () => {
  for (const message of [
    { role: 'user', content: [null] },
    { role: 'user', content: [{ type: 'refusal', refusal: 'wrong role' }] },
    { role: 'assistant', content: [{ type: 'refusal', refusal: 42 }] },
    { role: 'developer', content: [{ type: 'text', text: {} }] },
  ])
    expect(validateRequest({ model: 'agent', messages: [message] }).valid).toBe(false);
  expect([...extractMessageContent(typed)].map((f) => ({ text: f.text, path: f.path }))).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        text: 'I cannot fulfill that request.',
        path: '/2/content/0/refusal',
      }),
    ]),
  );
});

it.each([{ type: 'text', text: 'malformed' }, 7, true, null, undefined])(
  'rejects a malformed developer content container before conversion',
  (content) => {
    expect(
      validateRequest({ model: 'agent', messages: [{ role: 'developer', content }] }),
    ).toMatchObject({ valid: false });
  },
);
it('accepts plain and typed developer instructions and null or omitted content on a tool declaration', () => {
  const user = { role: 'user', content: 'Hi' };
  for (const content of ['plain', [{ type: 'text', text: 'typed' }]]) {
    expect(
      validateRequest({ model: 'agent', messages: [{ role: 'developer', content }, user] }),
    ).toMatchObject({ valid: true });
  }
  for (const content of [null, undefined]) {
    expect(
      validateRequest({
        model: 'agent',
        messages: [
          {
            role: 'assistant',
            content,
            tool_calls: [
              { id: 'a', type: 'function', function: { name: 'lookup', arguments: '{}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'a', content: 'result' },
        ],
      }),
    ).toMatchObject({ valid: true });
  }
});

it.each(['', 'Reasoning without a visible answer'])(
  'accepts its own empty assistant message with reasoning %j',
  (reasoning) => {
    const { choices } = buildNonStreamingResponse(
      { requestId: 'response', model: 'agent', created: 1 },
      '',
      reasoning,
      new Map(),
      { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    );
    const message = choices[0].message;
    expect(message.content).toBeNull();
    expect(message.tool_calls).toBeUndefined();
    const history = [message, { role: 'user', content: 'Continue.' }] satisfies ChatMessage[];
    expect(validateRequest({ model: 'agent', messages: history }).valid).toBe(true);
    expect(convertMessages(history)).toEqual([{ role: 'assistant', content: '' }, history[1]]);
  },
);

it.each([
  { role: 'assistant' },
  { role: 'assistant', tool_calls: [] },
  ...['user', 'system', 'developer', 'tool'].map((role) => ({ role, content: null })),
])('rejects invalid empty content in %j', (message) => {
  expect(validateRequest({ model: 'agent', messages: [message] })).toEqual({
    valid: false,
    error: 'messages[0].content must be a string or an array of content parts',
  });
});

it('protects each direct refusal exactly once while scanning other submitted text', () => {
  const messages = [
    {
      role: 'assistant',
      content: [
        {
          type: 'refusal',
          refusal: 'Unique refusal',
          additional: { description: 'Adjacent text' },
        },
        { type: 'unknown', refusal: 'Unrecognized content' },
      ],
    },
  ];
  for (const input of [messages, snapshotExternalMessages(messages)]) {
    const parts = [...extractMessageContent(input)];
    expect(
      parts.filter((part) => part.path === '/0/content/0/refusal').map((part) => part.text),
    ).toEqual(['Unique refusal']);
    expect(parts.some((part) => part.text === 'Adjacent text')).toBe(true);
    expect(parts.some((part) => part.text === 'Unrecognized content')).toBe(true);
    const assembled = parts.find((part) => part.source === 'assembled_context');
    expect(assembled?.text.match(/Unique refusal/g)).toHaveLength(1);
  }
});
