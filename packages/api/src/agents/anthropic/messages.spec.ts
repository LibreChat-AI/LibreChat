import { initializeModel, Providers } from '@librechat/agents';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { applyMessageLimits, unsupportedMessagesTools } from './limits';
import { formatResponseMessages } from '../responses/continuation';
import { convertInputToMessages } from '../responses/service';
import { readAnthropicMessages } from './request';
import { supportsMessagesModel } from './index';

const base = {
  model: 'agent-1',
  max_tokens: 10,
  messages: [{ role: 'user', content: 'question' }],
};
describe('Messages request admission', () => {
  it('preserves system instructions, mixed text/documents, and text around ordered tool use', () => {
    const tool = { type: 'tool_use', name: 'lookup', id: 'call-a', input: { query: 'ok' } };
    const doc = { type: 'document', source: { type: 'file', file_id: 'owned-file' } };
    const message = readAnthropicMessages({
      ...base,
      system: [{ type: 'text', text: 'system' }],
      messages: [
        base.messages[0],
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'before' }, tool, { type: 'text', text: 'after' }],
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call-a',
              content: [{ type: 'text', text: 'record' }, doc],
            },
            doc,
          ],
        },
      ],
    });
    const grouped = convertInputToMessages(message.input, 2, undefined, true);
    expect(grouped[2]).toMatchObject({
      role: 'assistant',
      content: [{ text: 'before' }, { type: 'tool_call' }, { text: 'after' }],
    });
    expect(grouped.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(message).toMatchObject({
      store: false,
      max_output_tokens: 10,
      input: [
        { role: 'system', content: 'system' },
        { role: 'user' },
        { role: 'assistant', content: [{ text: 'before' }] },
        { type: 'function_call', call_id: 'call-a', arguments: '{"query":"ok"}' },
        { role: 'assistant', content: [{ text: 'after' }] },
        {
          type: 'function_call_output',
          call_id: 'call-a',
          output: [
            { type: 'input_text', text: 'record' },
            { type: 'input_file', file_id: 'owned-file' },
          ],
        },
        { role: 'user', content: [{ type: 'input_file', file_id: 'owned-file' }] },
      ],
    });
  });
  it.each([
    { ...base, private_field: true },
    { ...base, max_tokens: 0 },
    { ...base, stream: 1 },
    {
      ...base,
      messages: [
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'foreign', content: 'private-payload' }],
        },
      ],
    },
    {
      ...base,
      messages: [
        {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: 'private-payload', signature: 'untrusted' }],
        },
      ],
    },
    { ...base, tool_choice: { type: 'any' } },
  ])('rejects unsupported or unmatched inputs before dispatch', (request) => {
    expect(() => readAnthropicMessages(request)).toThrow(TypeError);
    expect(() => readAnthropicMessages(request)).not.toThrow(/private-payload/);
  });
});

it.each([
  [Providers.OPENAI, 'gpt-4.1', false, 'max_tokens'],
  [Providers.OPENAI, 'gpt-5', false, 'max_completion_tokens'],
  [Providers.OPENAI, 'gpt-4.1', true, 'max_output_tokens'],
  [Providers.ANTHROPIC, 'claude-sonnet-4-6', false, 'max_tokens'],
] as const)(
  'delivers the lower admin or caller ceiling on the actual %s %s request with Responses=%s',
  async (provider, model, useResponsesApi, key) => {
    const captured: Record<string, unknown>[] = [];
    const fetch = async (_url: unknown, init?: RequestInit) => {
      captured.push(JSON.parse(String(init?.body)));
      return new Response('{}', { status: 400, headers: { 'Content-Type': 'application/json' } });
    };
    const options = {
      model,
      useResponsesApi,
      apiKey: 'test',
      streaming: false,
      maxRetries: 0,
      maxTokens: 8,
    };
    applyMessageLimits(options, provider, { maxTokens: 13 });
    const chat =
      provider === Providers.ANTHROPIC
        ? initializeModel({ provider, clientOptions: { ...options, clientOptions: { fetch } } })
        : initializeModel({ provider, clientOptions: { ...options, configuration: { fetch } } });
    await chat.invoke('hello').catch(() => undefined);
    expect(captured).toHaveLength(1);
    expect(captured[0][key]).toBe(8);
    expect(
      Object.keys(captured[0]).filter((key) =>
        ['max_output_tokens', 'max_completion_tokens', 'max_tokens'].includes(key),
      ),
    ).toEqual([key]);
  },
);

it.each([
  [4000, 13],
  [7, 7],
])(
  'keeps the native Anthropic invocation ceiling %i within the caller limit',
  async (configured, expected) => {
    const bodies: Array<{ max_tokens: number }> = [];
    const options = {
      model: 'claude-sonnet-4-6',
      apiKey: 'test',
      streaming: false,
      maxRetries: 0,
      invocationKwargs: { max_tokens: configured },
      clientOptions: {
        fetch: async (_url: unknown, init?: RequestInit) => {
          bodies.push(JSON.parse(String(init?.body)));
          return new Response('{}', {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      },
    };
    applyMessageLimits(options, Providers.ANTHROPIC, { maxTokens: 13 });
    const model = initializeModel({ provider: Providers.ANTHROPIC, clientOptions: options });
    await model.invoke('hello').catch(() => undefined);
    expect(bodies.map((body) => body.max_tokens)).toEqual([expected]);
  },
);

it('requires host-model ownership before admitting registered SDK bindings', () => {
  const agent = { sdk_runtime: { id: 'remote', protocolVersion: 1 as const } };
  expect(supportsMessagesModel({}, {})).toBe(true);
  expect(
    supportsMessagesModel(agent, {
      sdkRuntimes: { remote: { roles: ['USER'], module: './runtime.cjs' } },
    }),
  ).toBe(false);
  const remote = {
    url: 'ws://localhost/sdk',
    secret: 'fixture',
    connectTimeoutMs: 1000,
    rpcTimeoutMs: 1000,
    maxFrameBytes: 8192,
    maxBufferedBytes: 8192,
    maxRunMs: 30000,
  };
  expect(
    supportsMessagesModel(agent, { sdkRuntimes: { remote: { roles: ['USER'], remote } } }),
  ).toBe(false);
  expect(
    supportsMessagesModel(agent, {
      sdkRuntimes: { remote: { roles: ['USER'], remote: { ...remote, hostModel: true } } },
    }),
  ).toBe(true);
});

it.each([
  [Providers.ANTHROPIC, false],
  [Providers.OPENAI, false],
  [Providers.OPENAI, true],
] as const)(
  'sends actual forced, automatic, and disabled tool choices on %s (Responses %s)',
  async (provider, useResponsesApi) => {
    for (const choice of [
      { type: 'tool', name: 'lookup', disable_parallel_tool_use: true },
      { type: 'any' },
      { type: 'none' },
      { type: 'auto', disable_parallel_tool_use: true },
    ] as const) {
      let body: Record<string, unknown> = {};
      const fetch = async (_url: unknown, init?: RequestInit) => {
        body = JSON.parse(String(init?.body));
        return new Response('{}', { status: 400, headers: { 'content-type': 'application/json' } });
      };
      const options = {
        model: provider === Providers.ANTHROPIC ? 'claude-sonnet-4-6' : 'gpt-4.1',
        useResponsesApi,
        streaming: false,
        maxRetries: 0,
        apiKey: 'fixture',
      };
      applyMessageLimits(options, provider, { maxTokens: 12, choice });
      const model =
        provider === Providers.ANTHROPIC
          ? initializeModel({ provider, clientOptions: { ...options, clientOptions: { fetch } } })
          : initializeModel({ provider, clientOptions: { ...options, configuration: { fetch } } });
      const tools = [
        {
          type: 'function' as const,
          function: {
            name: 'lookup',
            description: 'Read a record',
            parameters: { type: 'object', properties: {} },
          },
        },
      ];
      if (!(model instanceof BaseChatModel) || !model.bindTools)
        throw Error('Expected a bindable chat model');
      await model
        .bindTools(tools)
        .invoke('hello')
        .catch(() => undefined);
      if (provider === Providers.ANTHROPIC) expect(body.tool_choice).toEqual(choice);
      else {
        const named = useResponsesApi
          ? { type: 'function', name: 'lookup' }
          : { type: 'function', function: { name: 'lookup' } };
        const expected = { tool: named, any: 'required', none: 'none', auto: 'auto' };
        expect(body.tool_choice).toEqual(expected[choice.type]);
        if ('disable_parallel_tool_use' in choice) expect(body.parallel_tool_calls).toBe(false);
      }
    }
  },
);

it('sends an actual failed tool_result on the provider wire with its original result text and ID', async () => {
  const failedTools = new Set<string>();
  const request = readAnthropicMessages(
    {
      ...base,
      messages: [
        { role: 'user', content: 'inspect' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'before the call' },
            { type: 'tool_use', id: 'call_71', name: 'lookup', input: {} },
            { type: 'text', text: 'after the call' },
          ],
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call_71',
              is_error: true,
              content: 'fixture failure',
            },
          ],
        },
      ],
    },
    { failedTools },
  );
  const submitted = convertInputToMessages(request.input, 2, undefined, true, failedTools);
  const formatted = formatResponseMessages(submitted, new Set(['lookup']), false, true).messages;
  let body: { messages?: { role: string; content: unknown }[] } = {};
  const fetch = async (_url: unknown, options?: RequestInit) => {
    body = JSON.parse(String(options?.body));
    return new Response('{}', { status: 400, headers: { 'content-type': 'application/json' } });
  };
  const model = initializeModel({
    provider: Providers.ANTHROPIC,
    clientOptions: {
      model: 'claude-sonnet-4-6',
      apiKey: 'fixture',
      streaming: false,
      clientOptions: { fetch, maxRetries: 0 },
    },
  });
  await model.invoke(formatted).catch(() => undefined);
  expect(body.messages?.find((item) => item.role === 'assistant')).toMatchObject({
    content: [
      { type: 'text', text: 'before the call' },
      { type: 'tool_use', id: 'call_71', name: 'lookup', input: {} },
      { type: 'text', text: 'after the call' },
    ],
  });
  expect(body.messages?.[body.messages.length - 1]).toMatchObject({
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: 'call_71', is_error: true, content: 'fixture failure' },
    ],
  });
});

it('checks lazy recipients before admitting failed or interleaved tool history', () => {
  const recipients = [
    { provider: Providers.ANTHROPIC, lazySubagentConfigs: [{ provider: Providers.OPENAI }] },
  ];
  expect(unsupportedMessagesTools({ failedTools: new Set(['f']) }, recipients, 0)).toMatch(
    /failed/,
  );
  expect(
    unsupportedMessagesTools({ failedTools: new Set(), orderedToolTurn: true }, recipients, 0),
  ).toMatch(/interleaved/);
});
