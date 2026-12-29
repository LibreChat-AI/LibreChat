import { createHash } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { responseReasoningLimitsSchema } from 'librechat-data-provider';
import { AIMessage, HumanMessage, ToolMessage } from '@librechat/agents/langchain/messages';
import { Providers, initializeModel, appendProviderMessageProvenance } from '@librechat/agents';
import type { ResponseReasoningLimits, TAgentsEndpoint } from 'librechat-data-provider';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { Response as ServerResponse } from 'express';
import type { OwnerText } from '~/protection/private/owner';
import type { Response as ResponsesBody } from './types';
import type { BaseInitializeParams } from '~/types';
import type { InternalMessage } from './service';
import {
  buildAggregatedResponse,
  createAggregatorEventHandlers,
  createResponsesEventHandlers,
  createResponseAggregator,
  convertInputToMessages,
} from './service';
import {
  createResponseReasoning,
  getPrivateResponseReasoning,
  ResponseReasoningError,
  unlockResponseReasoning,
} from './reasoning';
import { loadForegroundResponseHistory, projectStoredResponseMessage } from './foreground';
import { createKeylessText, openTestText } from '~/protection/private/keys.helper';
import { rememberOpenAITransport } from '~/endpoints/openai/transportIdentity';
import { createPrivateTextCipher } from '~/protection/private/crypto';
import { initializeCustom } from '~/endpoints/custom/initialize';
import { derivePurposeKey } from '~/protection/private/keys';
import { createOwnerText } from '~/protection/private/owner';
import { prepareResponseReasoningPrompt } from './prompt';
import { formatResponseMessages } from './continuation';
import { assembleSystemPrompt } from '../systemParts';
import { responsePrivateReasoning } from './types';
import { createResponseTracker } from './handlers';

const owner = { userId: 'owner', tenantId: 'tenant' };
const key = '6a'.repeat(32);
const sharedText = openTestText(key);
const config = { id: 'agent', provider: 'openAI', model: 'gpt-fixture', endpoint: 'openAI' };
const empty = () => ({ output: [] }) as unknown as ResponsesBody;
const visible = (text: string) => {
  const aggregator = createResponseAggregator();
  aggregator.addText(text);
  return buildAggregatedResponse(
    { responseId: 'resp_test', model: config.id, createdAt: 1 },
    aggregator,
  );
};
const formatReplay = (input: Parameters<typeof convertInputToMessages>[0]) =>
  formatResponseMessages(convertInputToMessages(input), new Set(), true, true).messages;
const context = (agent = config, user = owner) =>
  createResponseReasoning(user, agent, [agent], sharedText, {
    includeEncrypted: true,
    store: false,
  });
const openaiOutput = {
  id: 'resp_provider_1',
  object: 'response',
  model: config.model,
  created_at: 1,
  status: 'completed',
  store: false,
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  output: [
    { type: 'reasoning', id: 'rs_native', summary: [], encrypted_content: 'provider-ciphertext' },
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      id: 'msg_1',
      content: [{ type: 'output_text', text: 'original answer', annotations: [], logprobs: [] }],
    },
  ],
};

it.each([
  { instructions: 'Brief.' },
  { instructions: 'Brief.', endpoint: 'azureOpenAI' },
  { instructions: 'Long instructions. '.repeat(1024) },
  { additional_instructions: 'Remember this.' },
  { toolContextMap: { search: 'Use search.' } },
  { dynamicToolContextMap: { clock: 'Today is Monday.' } },
  { instructions: '' },
  { instructions: 'Remove after turn one.', next: '' },
  { instructions: '', next: 'Start on turn two.' },
  { instructions: 'First.', next: 'Changed.' },
])(
  'keeps one copy of the current instructions across four stored questions (case %#)',
  async (parts) => {
    const history: (InternalMessage & {
      responseReasoning?: ReturnType<typeof getPrivateResponseReasoning>;
    })[] = [];
    const expected: number[] = [];
    const counts: number[] = [];
    let retained = '';
    for (let turn = 1; turn <= 4; turn++) {
      const modelKwargs: { previous_response_id?: string; include?: string[] } = {};
      const current = 'next' in parts && turn > 1 ? { instructions: parts.next } : parts;
      const instructions = Object.values(assembleSystemPrompt(current)).join('');
      const agent = {
        ...config,
        ...current,
        model_parameters: { model: config.model, useResponsesApi: true, modelKwargs },
      };
      const question = { role: 'user' as const, content: 'Q' };
      const { formattedMessages, reasonState } = prepareResponseReasoningPrompt(
        {
          formattedMessages: formatResponseMessages([...history, question], new Set(), false, true)
            .messages,
          modelBoundFiles: [],
          initialSummary: undefined,
          indexTokenCountMap: undefined,
          hasVideo: false,
        },
        {
          principal: owner,
          primaryConfig: agent,
          runAgents: [agent],
          text: sharedText,
          request: {
            input: question.content,
            store: true,
            previous_response_id: history[history.length - 1]?.messageId,
          },
          previousMessages: history,
        },
      );
      // The provider retains both the system message and the exchange behind its pointer.
      const { previous_response_id: pointer, include } = agent.model_parameters.modelKwargs;
      expect(include).toEqual(
        agent.endpoint === 'azureOpenAI' ? ['reasoning.encrypted_content'] : undefined,
      );
      if (!instructions && !('next' in parts) && turn > 1)
        expect(pointer).toBe('resp_provider_' + (turn - 1));
      retained =
        (pointer ? retained : '') + instructions + formattedMessages.map((m) => m.text).join('');
      counts.push(retained.length);
      expected.push(instructions.length + 2 * turn - 1);
      retained += 'A';

      reasonState.capture(
        {
          content: 'A',
          response_metadata: {
            ...openaiOutput,
            __openai_responses_origin__: 'native',
            id: 'resp_provider_' + turn,
            store: true,
          },
        },
        { langgraph_node: 'agent=agent' },
      );
      const response = visible('A');
      await reasonState.append(response);
      history.push(question, {
        role: 'assistant',
        content: 'A',
        messageId: 'resp_local_' + turn,
        responseReasoning: getPrivateResponseReasoning(response),
      });
    }
    expect(counts).toEqual(expected);
  },
);

it('round trips provider-encrypted OpenAI reasoning through a stateless caller without exposing the upstream value', async () => {
  const wire: Record<string, unknown>[] = [];
  const fetch = jest.fn(async (_url: unknown, options?: RequestInit) => {
    wire.push(JSON.parse(String(options?.body)));
    return Response.json(openaiOutput);
  });
  const provider = initializeModel({
    provider: Providers.OPENAI,
    clientOptions: {
      apiKey: 'fixture-key',
      model: config.model,
      useResponsesApi: true,
      streaming: false,
      configuration: { baseURL: 'https://fixture.invalid/v1', fetch },
    },
  });
  const first = await provider.invoke([new HumanMessage('first question')]);
  const session = context();
  session.capture(first, { langgraph_node: 'agent=agent' });
  const response = visible('original answer');
  await session.append(response);
  expect(response.output).toHaveLength(2);
  expect(JSON.stringify(response.output)).not.toContain('provider-ciphertext');
  const history = formatReplay([...response.output, { role: 'user', content: 'next question' }]);
  context().restore(history, [], response.output);
  await provider.invoke(history);
  expect(wire[1].input).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: 'reasoning',
        id: 'rs_native',
        encrypted_content: 'provider-ciphertext',
      }),
    ]),
  );
  for (const other of [
    context(config, { ...owner, userId: 'other' }),
    context(config, { ...owner, tenantId: 'other' }),
    context({ ...config, id: 'other' }),
    context({ ...config, model: 'other' }),
    context({ ...config, endpoint: 'other' }),
  ]) {
    expect(() => other.restore([new AIMessage('original answer')], [], response.output)).toThrow(
      ResponseReasoningError,
    );
  }
  expect(() => context().restore([new AIMessage('edited answer')], [], response.output)).toThrow(
    ResponseReasoningError,
  );
  expect(() =>
    context().restore(
      history,
      [],
      [{ type: 'reasoning', id: 'rs_native', encrypted_content: 'provider-ciphertext' }],
    ),
  ).toThrow(ResponseReasoningError);
});

it('restores a Claude signature using the pinned Anthropic serializer', async () => {
  const agent = {
    ...config,
    provider: 'anthropic',
    model: 'claude-fixture',
    endpoint: 'anthropic',
  };
  const block = {
    type: 'thinking',
    thinking: 'protected thought',
    signature: 'signed-opaque-value',
  };
  const redacted = { type: 'redacted_thinking', data: 'redacted-opaque-value' };
  const raw = {
    type: 'message',
    id: 'msg_provider',
    role: 'assistant',
    model: agent.model,
    content: [block, redacted, { type: 'text', text: 'original answer' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  const wire: Record<string, unknown>[] = [];
  const fetch = jest.fn(async (_url: unknown, options?: RequestInit) => {
    wire.push(JSON.parse(String(options?.body)));
    return Response.json(raw);
  });
  const provider = initializeModel({
    provider: Providers.ANTHROPIC,
    clientOptions: {
      apiKey: 'fixture-key',
      model: agent.model,
      streaming: false,
      clientOptions: { baseURL: 'https://fixture.invalid', fetch },
    },
  });
  const first = await provider.invoke([new HumanMessage('question')]);
  const session = context(agent);
  session.capture(first, { langgraph_node: 'agent=agent' });
  const response = visible('original answer');
  await session.append(response);
  expect(response.output).toHaveLength(2);
  expect(JSON.stringify(response.output)).not.toMatch(
    /protected thought|signed-opaque-value|redacted-opaque-value/,
  );
  const history = formatReplay([...response.output, { role: 'user', content: 'next' }]);
  context(agent).restore(history, [], response.output);
  await provider.invoke(history);
  expect(wire[1].messages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        role: 'assistant',
        content: [block, redacted, { type: 'text', text: 'original answer' }],
      }),
    ]),
  );
});

it('sends original signed and redacted Bedrock blocks through Converse', async () => {
  const agent = {
    ...config,
    model: 'us.anthropic.claude-sonnet-4-20250514-v1:0',
    provider: 'bedrock',
    endpoint: 'bedrock',
    model_parameters: {
      credentials: { accessKeyId: 'fixture-id', secretAccessKey: 'fixture-key' },
    },
  };
  const signed = {
    reasoningContent: {
      reasoningText: { text: 'protected Bedrock thought', signature: 'test-signature' },
    },
  };
  const redacted = { reasoningContent: { redactedContent: Buffer.from([0, 1, 127, 255]) } };
  const requests: unknown[] = [];
  const wireContent = [
    signed,
    {
      reasoningContent: {
        redactedContent: redacted.reasoningContent.redactedContent.toString('base64'),
      },
    },
    { text: 'original answer' },
  ];
  const client = new BedrockRuntimeClient({
    region: 'us-east-1',
    credentials: { accessKeyId: 'fixture-id', secretAccessKey: 'fixture-key' },
    requestHandler: {
      async handle(request: { body?: unknown }) {
        requests.push(JSON.parse(String(request.body)));
        const body = {
          output: { message: { role: 'assistant', content: wireContent } },
          stopReason: 'end_turn',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          metrics: { latencyMs: 1 },
        };
        return {
          response: {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify(body)),
          },
        };
      },
    },
  });
  const model = initializeModel({
    provider: Providers.BEDROCK,
    clientOptions: { model: agent.model, region: 'us-east-1', client, streaming: false },
  });
  const session = context(agent);
  session.capture(await model.invoke([new HumanMessage('first')]), {
    langgraph_node: 'agent=agent',
  });
  const response = visible('original answer');
  await session.append(response);
  expect(response.output).toHaveLength(2);
  expect(JSON.stringify(response)).not.toMatch(/protected Bedrock thought|test-signature|AAF\/\/w/);
  const history = formatReplay([...response.output, { role: 'user', content: 'next' }]);
  context(agent).restore(history, [], response.output);
  await model.invoke(history);
  expect(requests[1]).toMatchObject({
    messages: expect.arrayContaining([{ role: 'assistant', content: wireContent }]),
  });
});

it('rejects conflicting duplicates and expiry of submitted items, and issues none for protected input', async () => {
  const capture = (configOverrides: Record<string, unknown> = {}) =>
    createResponseReasoning(owner, config, [config], sharedText, {
      includeEncrypted: true,
      store: true,
      ...configOverrides,
    });
  const raw = {
    content: 'answer',
    response_metadata: { ...openaiOutput, __openai_responses_origin__: 'native' },
  };
  const first = capture();
  first.capture(raw, { langgraph_node: 'agent=agent' });
  const response = visible('answer');
  await first.append(response);
  const item = response.output[1];
  if (item?.type !== 'reasoning' || !item.encrypted_content)
    throw new Error('Expected a sealed test item');
  const receipt = { id: item.id, encrypted_content: item.encrypted_content };
  const ai = () =>
    new AIMessage({ content: 'answer', additional_kwargs: { sourceMessageId: 'resp_owned' } });
  const history = [{ messageId: 'resp_owned', responseReasoning: [receipt] }];
  expect(() =>
    capture().restore([ai()], history, [
      { ...item, encrypted_content: `${item.encrypted_content}invalid` },
    ]),
  ).toThrow(ResponseReasoningError);
  const protectedContext = capture({ protectedInput: true });
  protectedContext.capture(raw, {});
  const omitted = empty();
  await protectedContext.append(omitted);
  expect(omitted.output).toEqual([]);
  jest.useFakeTimers();
  try {
    jest.setSystemTime(Date.now() + 30 * 24 * 60 * 60 * 1000);
    expect(() => capture().restore([ai()], history, [])).not.toThrow();
    expect(() => capture().restore([ai()], history, [item])).toThrow(ResponseReasoningError);
  } finally {
    jest.useRealTimers();
  }
});

describe('configured replay limits', () => {
  type Remote = NonNullable<TAgentsEndpoint['remoteApi']>;
  const prepare = (reasoning?: Remote['reasoning']) =>
    prepareResponseReasoningPrompt(
      {
        formattedMessages: [],
        modelBoundFiles: [],
        initialSummary: undefined,
        indexTokenCountMap: undefined,
        hasVideo: false,
      },
      {
        principal: owner,
        primaryConfig: config,
        runAgents: [config],
        text: sharedText,
        request: { input: 'question', include: ['reasoning.encrypted_content'] },
        previousMessages: [],
        appConfig: { endpoints: { agents: { remoteApi: { reasoning } } } },
      },
    ).reasonState;
  const limits = (change: Partial<ResponseReasoningLimits>) =>
    responseReasoningLimitsSchema.parse(change);
  const turn = async (state = prepare(), text = 'answer') => {
    const response = visible(text);
    state.wrapHandlers({ on_chat_model_end: { handle: jest.fn() } }).on_chat_model_end.handle(
      'on_chat_model_end',
      {
        output: {
          content: text,
          response_metadata: { ...openaiOutput, __openai_responses_origin__: 'native' },
        },
      },
      { langgraph_node: 'agent=agent' },
    );
    await state.append(response);
    return [...response.output, { role: 'user' as const, content: 'next' }];
  };
  const replay = (input: Awaited<ReturnType<typeof turn>>, reasoning?: Remote['reasoning']) => () =>
    prepare(reasoning).restore(formatReplay(input), [], input);

  it('continues from a 30-day-old item only if reasoning is retained that long', async () => {
    const standard = await turn();
    const longer = await turn(prepare(limits({ retentionDays: 60 })));
    expect(standard.filter((item) => 'type' in item && item.type === 'reasoning')).toHaveLength(1);
    expect(replay(standard)).not.toThrow();
    jest.useFakeTimers();
    try {
      jest.setSystemTime(Date.now() + 30 * 24 * 60 * 60 * 1000);
      expect(replay(standard)).toThrow(ResponseReasoningError);
      expect(replay(longer)).not.toThrow();
    } finally {
      jest.useRealTimers();
    }
  });

  it('refuses a request that brings back more than the configured items or bytes', async () => {
    const input = await turn();
    const twice = [...input, ...(await turn(prepare(), 'second answer'))];
    expect(replay(twice)).not.toThrow();
    expect(replay(input, limits({ maxReplayItems: 1 }))).not.toThrow();
    expect(replay(twice, limits({ maxReplayItems: 1 }))).toThrow(ResponseReasoningError);
    expect(replay(input, limits({ maxReplayBytes: 10 }))).toThrow(ResponseReasoningError);
  });

  it('fills in the limits an override leaves out', async () => {
    const state = createResponseReasoning(owner, config, [config], sharedText, {
      includeEncrypted: true,
      store: false,
      limits: { maxReplayItems: 4 },
    });
    expect(replay(await turn(state))).not.toThrow();
  });
});

describe('reasoning that can no longer be used', () => {
  const native = {
    content: 'answer',
    response_metadata: { ...openaiOutput, __openai_responses_origin__: 'native' },
  };
  const policy = { includeEncrypted: true, store: true };
  const session = (
    agent: Parameters<typeof createResponseReasoning>[1] = config,
    change: {
      user?: typeof owner;
      agents?: Parameters<typeof createResponseReasoning>[2];
      text?: typeof sharedText;
      policy?: Partial<Parameters<typeof createResponseReasoning>[4]>;
    } = {},
  ) =>
    createResponseReasoning(
      change.user ?? owner,
      agent,
      change.agents ?? [agent],
      'text' in change ? change.text : sharedText,
      { ...policy, ...change.policy },
    );
  const issue = async () => {
    const state = session();
    state.capture(native, { langgraph_node: 'agent=agent' });
    const response = visible('answer');
    await state.append(response);
    const item = response.output[1];
    if (item?.type !== 'reasoning' || !item.encrypted_content) throw new Error('Expected an item');
    return { id: item.id, encrypted_content: item.encrypted_content };
  };
  const answer = (text = 'answer') =>
    new AIMessage({ content: text, additional_kwargs: { sourceMessageId: 'resp_owned' } });
  const row = (...responseReasoning: Awaited<ReturnType<typeof issue>>[]) => ({
    messageId: 'resp_owned',
    responseReasoning,
  });
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(logger, 'warn').mockImplementation();
  });
  afterEach(() => warn.mockRestore());

  it.each([
    ['the model changed', session({ ...config, model: 'other' }), 'unreadable', 'answer'],
    ['the endpoint changed', session({ ...config, endpoint: 'other' }), 'unreadable', 'answer'],
    [
      'the provider key changed',
      session({ ...config, model_parameters: { apiKey: 'rotated' } }),
      'unreadable',
      'answer',
    ],
    /** Under another CREDS_KEY a person gets another key. */
    [
      'the user is another, or CREDS_KEY was rotated',
      session(config, { text: openTestText('7b'.repeat(32), Buffer.alloc(32, 0x11)) }),
      'unreadable',
      'answer',
    ],
    ['CREDS_KEY is missing', session(config, { text: undefined }), 'agent_cannot_replay', 'answer'],
    ['the agent is another', session({ ...config, id: 'other' }), 'unreadable', 'answer'],
    [
      'a handoff agent was added',
      session(config, { agents: [config, { ...config, id: 'second' }] }),
      'agent_cannot_replay',
      'answer',
    ],
    [
      'content protection was turned on',
      session(config, { policy: { protectedInput: true } }),
      'agent_cannot_replay',
      'answer',
    ],
    [
      'another summary model was set',
      session(config, { policy: { summarization: { enabled: true, model: 'other' } } }),
      'agent_cannot_replay',
      'answer',
    ],
    ['the stored text was edited', session(), 'history_mismatch', 'edited'],
  ])(
    'when %s, a stored turn goes on without it and a submitted item is refused',
    async (_cause, state, reason, text) => {
      const receipt = await issue();
      const messages = [answer(text), new HumanMessage('next')];
      const before = JSON.stringify(messages);
      const same = state.prepareProviderPrompt(
        messages,
        [row(receipt)],
        'next',
        'resp_owned',
        true,
      );
      expect(same).toBe(messages);
      expect(JSON.stringify(messages)).toBe(before);
      expect(warn.mock.calls).toEqual([
        [
          `[Responses API] Continuing without stored reasoning that cannot be used (items: 1, reason: ${reason})`,
        ],
      ]);
      const item = { type: 'reasoning' as const, ...receipt };
      for (const history of [[], [row(receipt)]]) {
        const attempt = () => state.restore([answer(text)], history, [item]);
        expect(attempt).toThrow(ResponseReasoningError);
        expect(attempt).not.toThrow(/provider-ciphertext|rs_native/);
      }
    },
  );

  it.each([
    ['a malformed id', (good: Awaited<ReturnType<typeof issue>>) => [{ ...good, id: 'rs_native' }]],
    [
      'a changed ciphertext',
      (good: Awaited<ReturnType<typeof issue>>) => [
        { ...good, encrypted_content: `${good.encrypted_content.slice(0, -8)}AAAAAAA=` },
      ],
    ],
    [
      'two values under one id',
      async (good: Awaited<ReturnType<typeof issue>>) => [
        good,
        { ...good, encrypted_content: (await issue()).encrypted_content },
      ],
    ],
    [
      'a good item beside a bad one',
      async (good: Awaited<ReturnType<typeof issue>>) => [
        good,
        { ...(await issue()), id: good.id.replace(/.$/, 'x') },
      ],
    ],
  ])('drops all of a stored turn for %s', async (_kind, receipts) => {
    const messages = [answer()];
    expect(session().restore(messages, [row(...(await receipts(await issue())))], [])).toEqual({
      restored: 0,
    });
    expect(messages[0].additional_kwargs.reasoning).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("does not continue from the provider's own copy once an earlier turn was left out", async () => {
    const turns = await Promise.all(
      ['first', 'second'].map(async (text) => {
        const state = session();
        const output = {
          content: text,
          response_metadata: {
            ...openaiOutput,
            __openai_responses_origin__: 'native',
            id: 'resp_provider_' + text,
            store: true,
          },
        };
        state.capture(output, { langgraph_node: 'agent=agent' });
        const response = visible(text);
        await state.append(response);
        const item = response.output[1];
        if (item?.type !== 'reasoning' || !item.encrypted_content)
          throw new Error('Expected an item');
        return {
          messageId: 'resp_' + text,
          responseReasoning: [{ id: item.id, encrypted_content: item.encrypted_content }],
        };
      }),
    );
    const replay = (first: string) =>
      session().restore(
        [first, 'second'].map(
          (content, index) =>
            new AIMessage({
              content,
              additional_kwargs: { sourceMessageId: turns[index].messageId },
            }),
        ),
        turns,
        [],
        'resp_second',
      );
    expect(replay('first').previous).toEqual({
      previousResponseId: 'resp_provider_second',
      startIndex: 2,
    });
    expect(replay('edited')).toEqual({ restored: 1 });
  });

  it('leaves expired reasoning out without a warning', async () => {
    const history = [row(await issue())];
    jest.useFakeTimers();
    try {
      jest.setSystemTime(Date.now() + 30 * 24 * 60 * 60 * 1000);
      expect(session().restore([answer()], history, [])).toEqual({ restored: 0 });
    } finally {
      jest.useRealTimers();
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps the reasoning of other turns, and never joins the segments of a turn it drops', async () => {
    const agent = { ...config, provider: 'anthropic', endpoint: 'anthropic', model: 'claude' };
    const signed = (thinking: string) => ({ type: 'thinking', thinking, signature: thinking });
    const native = ({ id, name, args }: { id: string; name: string; args: object }) => [
      signed(id),
      { type: 'text', text: 'Looking ' + id },
      { type: 'tool_use', id, name, input: args },
    ];
    const issueTurn = async (turn: string) => {
      const calls = ['a', 'b'].map((name) => ({ id: turn + name, name: 'lookup', args: { name } }));
      const state = session(agent, { policy: { includeEncrypted: false } });
      for (const call of calls)
        state.capture(
          {
            content: native(call),
            tool_calls: [call],
          },
          { langgraph_node: 'agent=agent' },
        );
      const response = empty();
      await state.append(response);
      const messageId = 'resp_' + turn;
      const said = (content: string, tool_calls: typeof calls = []) => {
        const message = new AIMessage({ content, tool_calls });
        appendProviderMessageProvenance(message, {
          attribution: 'model',
          sourceMessageId: messageId,
        });
        return message;
      };
      return {
        said,
        history: { messageId, responseReasoning: getPrivateResponseReasoning(response) },
        messages: calls.flatMap((call) => [
          said('Looking ' + call.id),
          said('', [call]),
          new ToolMessage({ content: 'found', tool_call_id: call.id }),
        ]),
      };
    };
    const first = await issueTurn('first');
    const second = await issueTurn('second');
    expect(first.history.responseReasoning).toHaveLength(2);
    const edited = first.messages.slice();
    edited[3] = first.said('Edited');
    const messages: BaseMessage[] = [...edited, ...second.messages];
    const result = session(agent).restore(messages, [first.history, second.history], []);
    expect(result).toEqual({ restored: 2 });
    expect(messages.slice(0, edited.length)).toEqual(edited);
    expect(messages.slice(edited.length).map((message) => message.content)).toEqual([
      native({ id: 'seconda', name: 'lookup', args: { name: 'a' } }),
      'found',
      native({ id: 'secondb', name: 'lookup', args: { name: 'b' } }),
      'found',
    ]);
    expect(warn.mock.calls).toEqual([
      [expect.stringContaining('items: 2, reason: history_mismatch')],
    ]);
  });
});

describe.each(['anthropic', 'bedrock'])('readable reasoning of a %s run', (provider) => {
  const agent = {
    ...config,
    provider,
    endpoint: provider,
    model: 'claude-fixture',
    model_parameters: {
      credentials: { accessKeyId: 'fixture-id', secretAccessKey: 'fixture-key' },
    },
  };
  const block =
    provider === 'anthropic'
      ? { type: 'thinking', thinking: 'A tool helps.', signature: 'private-signature' }
      : {
          type: 'reasoning_content',
          reasoningText: { text: 'A tool helps.', signature: 'private-signature' },
        };

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])('reaches the caller with include %s and store %s', async (includeEncrypted, store) => {
    const body = { responseId: 'resp_saved', model: agent.id, createdAt: 1 };
    const state = () =>
      createResponseReasoning(owner, agent, [agent], sharedText, { includeEncrypted, store });
    const run = (handlers: ReturnType<typeof createAggregatorEventHandlers>, session = state()) => {
      const { on_chat_model_end: end } = handlers;
      const wrapped = session.wrapHandlers({
        on_reasoning_delta: handlers.on_reasoning_delta,
        on_message_delta: handlers.on_message_delta,
        on_chat_model_end: {
          handle: (event: string, data?: unknown, _metadata?: unknown) => end.handle(event, data),
        },
      });
      wrapped.on_reasoning_delta.handle('on_reasoning_delta', {
        id: 'step',
        delta: { content: [{ type: 'think', think: 'A tool helps.' }] },
      });
      wrapped.on_message_delta.handle('on_message_delta', {
        id: 'step',
        delta: { content: [{ type: 'text', text: 'answer' }] },
      });
      wrapped.on_chat_model_end.handle(
        'on_chat_model_end',
        { output: { content: [block, { type: 'text', text: 'answer' }] } },
        { langgraph_node: 'agent=agent' },
      );
      return session;
    };
    const aggregator = createResponseAggregator();
    const session = run(createAggregatorEventHandlers(aggregator));
    const json = buildAggregatedResponse(body, aggregator);
    await session.append(json);
    const readable = {
      type: 'reasoning',
      content: [{ type: 'reasoning_text', text: 'A tool helps.' }],
    };
    expect(json.output[0]).toMatchObject(readable);
    expect(json.output.some((item) => 'encrypted_content' in item)).toBe(includeEncrypted);
    expect(projectStoredResponseMessage(json, 'root').content[0]).toEqual({
      type: 'think',
      think: 'A tool helps.',
    });

    const write = jest.fn();
    const stream = createResponsesEventHandlers({
      res: { write } as unknown as ServerResponse,
      tracker: createResponseTracker(),
      context: body,
    });
    run(stream.handlers as ReturnType<typeof createAggregatorEventHandlers>);
    expect(stream.prepareStreamResponse().output[0]).toMatchObject(readable);
    const sent = write.mock.calls.join('');
    expect(sent).toContain('A tool helps.');
    expect(sent + JSON.stringify(json.output)).not.toContain('private-signature');
  });
});

it('restores a signed caller tool round only when its original text, arguments and call ID match', async () => {
  const agent = {
    ...config,
    provider: 'anthropic',
    endpoint: 'anthropic',
    model: 'claude-fixture',
  };
  const block = {
    type: 'thinking',
    thinking: 'native signed thought',
    signature: 'original-signature',
  };
  const redacted = { type: 'redacted_thinking', data: 'redacted-original' };
  const call = { id: 'toolu_fixture', name: 'lookup', args: { key: 'a' } };
  const sibling = { id: 'toolu_second', name: 'lookup', args: { key: 'b' } };
  const input = { type: 'tool_use', id: call.id, name: call.name, input: call.args };
  const second = { type: 'tool_use', id: sibling.id, name: sibling.name, input: sibling.args };
  const text = { type: 'text' as const, text: 'I will look it up.' };
  const between = { type: 'text' as const, text: 'I will check the alternative.' };
  let native = [block, redacted, text, input, second];
  const wire: { messages: unknown[] }[] = [];
  const fetch = jest.fn(async (_url: unknown, options?: RequestInit) => {
    wire.push(JSON.parse(String(options?.body)));
    return Response.json({
      type: 'message',
      id: 'msg_fixture',
      model: agent.model,
      role: 'assistant',
      content: native,
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  });
  const model = initializeModel({
    provider: Providers.ANTHROPIC,
    clientOptions: {
      apiKey: 'fixture-key',
      model: agent.model,
      streaming: false,
      clientOptions: { baseURL: 'https://fixture.invalid', fetch },
    },
  });
  const first = await model.invoke([new HumanMessage('lookup')]);
  const session = context(agent);
  session.capture(first, { langgraph_node: 'agent=agent' });
  const response = empty();
  await session.append(response);
  const output = [
    {
      type: 'message' as const,
      role: 'assistant' as const,
      content: [{ type: 'output_text' as const, text: text.text, annotations: [], logprobs: [] }],
    },
    ...[call, sibling].flatMap((tool) => [
      {
        type: 'function_call' as const,
        id: 'fc_' + tool.id,
        call_id: tool.id,
        name: tool.name,
        arguments: JSON.stringify(tool.args),
      },
      { type: 'function_call_output' as const, call_id: tool.id, output: 'result ' + tool.id },
    ]),
    ...response.output,
  ];
  const replay = (items: typeof output) => {
    const wireInput = JSON.parse(JSON.stringify(items));
    const canonical = formatResponseMessages(
      convertInputToMessages(wireInput),
      new Set(['lookup']),
      true,
    ).messages;
    return context(agent).prepareProviderPrompt(canonical, [], wireInput, undefined, false);
  };
  expect(replay(output.slice(0, -1)).map((m) => m.getType())).toEqual([
    'ai',
    'ai',
    'tool',
    'ai',
    'tool',
  ]);
  const history = replay(output);
  const unstamped = [
    new AIMessage(text.text),
    new AIMessage({ content: '', tool_calls: [call, sibling] }),
  ];
  expect(() => context(agent).restore(unstamped, [], response.output)).not.toThrow();
  expect(unstamped).toHaveLength(1);
  await model.invoke(history);
  expect(wire[1].messages).toEqual([
    { role: 'assistant', content: [block, redacted, text, input, second] },
    {
      role: 'user',
      content: [call, sibling].map((tool) => ({
        type: 'tool_result',
        tool_use_id: tool.id,
        content: 'result ' + tool.id,
      })),
    },
  ]);
  for (const role of ['user', 'system', 'developer']) {
    const crossed = [
      ...output.slice(0, 2),
      { type: 'message', role, content: 'between call and result' },
      ...output.slice(2),
    ];
    expect(() => replay(crossed as typeof output)).toThrow(ResponseReasoningError);
    expect(() => replay(crossed.slice(0, -1) as typeof output)).not.toThrow();
  }
  for (const bad of [
    [...output, ...output.slice(0, 5)],
    [
      output[0],
      { type: 'message', role: 'user', content: 'intervening caller' },
      ...output.slice(1),
    ],
    [output[0], ...output.slice(3, 5), ...output.slice(1, 3), ...output.slice(5)],
  ])
    expect(() => replay(bad as typeof output)).toThrow(ResponseReasoningError);
  for (const bad of [
    new AIMessage({ content: 'edited', tool_calls: [call] }),
    new AIMessage({ content: [text], tool_calls: [{ ...call, args: { key: 'b' } }] }),
    new AIMessage({ content: [text], tool_calls: [{ ...call, id: 'toolu_other' }] }),
  ])
    expect(() => context(agent).restore([bad], [], response.output)).toThrow(
      ResponseReasoningError,
    );
  native = [block, redacted, text, input, between, second];
  const interleaved = await model.invoke([new HumanMessage('two lookups')]);
  const issuer = context(agent);
  issuer.capture(interleaved, { langgraph_node: 'agent=agent' });
  const carrier = empty();
  await issuer.append(carrier);
  expect(carrier.output).toHaveLength(1);
  const message = (parts: string[]) => ({
    ...output[0],
    type: 'message',
    role: 'assistant',
    content: parts.map((value) => ({
      type: 'output_text',
      text: value,
      annotations: [],
      logprobs: [],
    })),
  });
  const responseContext = { responseId: 'resp_fixture', model: agent.id, createdAt: 1 };
  const aggregator = createResponseAggregator();
  const stream = createResponsesEventHandlers({
    res: { write: jest.fn() } as unknown as ServerResponse,
    tracker: createResponseTracker(),
    context: responseContext,
  });
  const json = createAggregatorEventHandlers(aggregator);
  const forward = (event: string, data: unknown) => {
    stream.handlers[event]?.handle(event, data);
    json[event]?.handle(event, data);
  };
  for (const [index, tool] of [call, sibling].entries()) {
    forward('on_message_delta', {
      id: 'provider',
      delta: {
        content: [{ type: 'text', text: index ? between.text : text.text, index: index * 2 + 1 }],
      },
    });
    forward('on_run_step', {
      id: 'step' + index,
      roundId: 'one-turn',
      stepDetails: {
        type: 'tool_calls',
        tool_calls: [{ id: tool.id, name: tool.name, args: JSON.stringify(tool.args) }],
      },
    });
  }
  forward('on_chat_model_end', { output: interleaved });
  for (const tool of [call, sibling])
    forward('on_tool_end', { tool_call_id: tool.id, output: 'result ' + tool.id });
  for (const emitted of [
    stream.prepareStreamResponse().output,
    buildAggregatedResponse(responseContext, aggregator).output,
  ]) {
    await model.invoke(replay([...emitted, ...carrier.output] as typeof output));
    expect(wire[wire.length - 1].messages[0]).toEqual({ role: 'assistant', content: native });
  }
  expect(() =>
    replay([
      message([text.text + 'I']),
      output[1],
      message([between.text.slice(1)]),
      output[3],
      output[2],
      output[4],
      ...carrier.output,
    ] as typeof output),
  ).toThrow(ResponseReasoningError);
});

it('captures only primary model completions with isolated children and excludes shared handoffs', async () => {
  const child = { ...config, id: 'child' };
  const primary = { ...config, subagentAgentConfigs: [child] };
  const raw = {
    content: 'answer',
    response_metadata: { ...openaiOutput, __openai_responses_origin__: 'native' },
  };
  const isolated = createResponseReasoning(owner, primary, [primary], sharedText, {
    includeEncrypted: true,
    store: true,
  });
  for (const source of [
    { langgraph_node: 'agent=child' },
    { langgraph_node: 'agent=agent', ls_model_name: 'alternate' },
    { langgraph_node: 'summarize' },
    {},
  ])
    isolated.capture(raw, source);
  isolated.capture(raw, { langgraph_node: 'agent=agent', ls_model_name: primary.model });
  const response = visible('answer');
  await isolated.append(response);
  expect(response.output).toHaveLength(2);
  const primaryTurn = formatReplay(response.output);
  isolated.restore(primaryTurn, [], response.output);
  expect(primaryTurn[0].additional_kwargs.reasoning).toMatchObject({ id: 'rs_native' });
  const shared = createResponseReasoning(owner, primary, [primary, child], sharedText, {
    includeEncrypted: true,
    store: true,
  });
  expect(() => shared.restore([new AIMessage('answer')], [], response.output)).toThrow(
    ResponseReasoningError,
  );
});

it('keeps private replay out of shared fallback and alternate summarization histories', async () => {
  const raw = {
    content: 'answer',
    response_metadata: { ...openaiOutput, __openai_responses_origin__: 'native' },
  };
  const primary = context();
  primary.capture(raw, { langgraph_node: 'agent=agent' });
  const issued = visible('answer');
  await primary.append(issued);
  const sessions = [
    createResponseReasoning(
      owner,
      { ...config, model_parameters: { fallbacks: [{ provider: 'other' }] } },
      [config],
      sharedText,
      { includeEncrypted: true, store: true },
    ),
    createResponseReasoning(owner, config, [config], sharedText, {
      includeEncrypted: true,
      store: true,
      summarization: { enabled: true, provider: 'other' },
    }),
  ];
  for (const session of sessions) {
    const history = [new AIMessage('answer')];
    expect(() => session.restore(history, [], issued.output)).toThrow(ResponseReasoningError);
    expect(history[0].additional_kwargs.reasoning).toBeUndefined();
  }
});

it.each(['anthropic', 'bedrock'])(
  'never issues an unreadable %s signed-block carrier above its block limit',
  async (provider) => {
    const agent = {
      ...config,
      provider,
      model_parameters: {
        credentials: { accessKeyId: 'fixture-id', secretAccessKey: 'fixture-key' },
      },
    };
    const content = Array.from({ length: 257 }, () =>
      provider === 'anthropic'
        ? { type: 'redacted_thinking', data: 'redacted' }
        : { type: 'reasoning_content', redactedContent: 'cmVkYWN0ZWQ=' },
    );
    const session = context(agent);
    session.capture(
      { content: [...content, { type: 'text', text: 'answer' }] },
      { langgraph_node: 'agent=agent' },
    );
    const result = empty();
    await session.append(result);
    expect(result.output).toEqual([]);
  },
);

it('binds resolved routing, authentication headers, query and credentials and declines dynamic transports', async () => {
  const options = {
    baseURL: 'https://fixture.invalid/v1',
    defaultHeaders: { Authorization: 'fixture-secret', 'x-tenant': 'first' },
    defaultQuery: { deployment: 'one' },
  };
  const configured = (model_parameters: Record<string, unknown>) => {
    const agent = { ...config, model_parameters };
    return createResponseReasoning(owner, agent, [agent], sharedText, {
      includeEncrypted: true,
      store: true,
    });
  };
  const raw = {
    content: 'answer',
    response_metadata: { ...openaiOutput, __openai_responses_origin__: 'native' },
  };
  const source = configured({ configuration: options, apiKey: 'first-key' });
  source.capture(raw, { langgraph_node: 'agent=agent' });
  const completion = visible('answer');
  await source.append(completion);
  expect(completion.output).toHaveLength(2);
  expect(JSON.stringify(completion)).not.toMatch(
    /fixture-secret|first-key|x-tenant|fixture.invalid/,
  );
  const same = configured({
    apiKey: 'first-key',
    configuration: {
      ...options,
      defaultHeaders: { 'x-tenant': 'first', Authorization: 'fixture-secret' },
    },
  });
  const history = formatReplay(completion.output);
  same.restore(history, [], completion.output);
  expect(history[0].additional_kwargs.reasoning).toMatchObject({ id: 'rs_native' });
  for (const changed of [
    {
      configuration: {
        ...options,
        defaultHeaders: { ...options.defaultHeaders, 'x-tenant': 'second' },
      },
      apiKey: 'first-key',
    },
    {
      configuration: {
        ...options,
        defaultHeaders: { ...options.defaultHeaders, Authorization: 'other-secret' },
      },
      apiKey: 'first-key',
    },
    { configuration: { ...options, defaultQuery: { deployment: 'two' } }, apiKey: 'first-key' },
    { configuration: options, apiKey: 'second-key' },
    {
      configuration: options,
      apiKey: 'first-key',
      clientOptions: { defaultHeaders: { 'x-tenant': 'first' } },
    },
    { configuration: options, apiKey: 'first-key', azureADTokenProvider: async () => 'rotating' },
    { configuration: { ...options, fetch: jest.fn() }, apiKey: 'first-key' },
    { configuration: options, apiKey: 'first-key', credentials: async () => ({}) },
  ])
    expect(() =>
      configured(changed).restore([new AIMessage('answer')], [], completion.output),
    ).toThrow(ResponseReasoningError);
  for (const factory of [
    { createClient: () => ({}) },
    { client: new Map() },
    { credentials: async () => ({}) },
    { configuration: { defaultHeaders: () => ({}) } },
  ]) {
    const dynamic = configured(factory);
    dynamic.capture(raw, { langgraph_node: 'agent=agent' });
    const omitted = empty();
    await dynamic.append(omitted);
    expect(omitted.output).toEqual([]);
  }
});

it('accepts a host-built fixed transport only while its actual functions and dispatcher match', async () => {
  const configOptions = {
    baseURL: 'https://fixture.invalid',
    fetch: jest.fn(),
    fetchOptions: { dispatcher: new Map() },
  };
  rememberOpenAITransport(configOptions, {
    baseURL: configOptions.baseURL,
    proxy: 'example-proxy',
  });
  const agent = { ...config, model_parameters: { configuration: configOptions } };
  const session = () =>
    createResponseReasoning(owner, agent, [agent], sharedText, {
      includeEncrypted: true,
      store: false,
    });
  const turn = session();
  turn.capture(
    {
      content: 'answer',
      response_metadata: { ...openaiOutput, __openai_responses_origin__: 'native' },
    },
    { langgraph_node: 'agent=agent' },
  );
  const response = visible('answer');
  await turn.append(response);
  expect(response.output).toHaveLength(2);
  expect(() => session().restore(formatReplay(response.output), [], response.output)).not.toThrow();
  configOptions.fetch = jest.fn();
  expect(() => session().restore([new AIMessage('answer')], [], response.output)).toThrow(
    ResponseReasoningError,
  );
});

it.each<[string, Record<string, unknown>]>([
  ['OpenAI-compatible', {}],
  ['Anthropic', { provider: 'anthropic' }],
  ['Anthropic with bearer sign-in', { provider: 'anthropic', bearerAuth: true }],
])(
  'replays reasoning on a custom endpoint whatever the header variables hold: %s',
  async (_kind, entry) => {
    const session = async (variable?: string) => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        OPENAI_CUSTOM_HEADERS: variable,
        ANTHROPIC_CUSTOM_HEADERS: variable,
      });
      const endpoints = {
        custom: [
          {
            name: 'Gateway',
            apiKey: 'key',
            baseURL: 'https://gateway.example/v1',
            models: {},
            ...entry,
          },
        ],
      };
      const { llmConfig, configOptions } = await initializeCustom({
        req: {
          user: { id: 'owner' },
          body: {},
          config: { endpoints, config: { endpoints } },
        },
        endpoint: 'Gateway',
        model_parameters: { model: config.model },
        db: {},
      } as unknown as BaseInitializeParams);
      const agent = {
        ...config,
        endpoint: 'Gateway',
        model_parameters: { ...llmConfig, ...(configOptions && { configuration: configOptions }) },
      };
      return createResponseReasoning(owner, agent, [agent], sharedText, {
        includeEncrypted: true,
        store: false,
      });
    };
    const turn = await session();
    turn.capture(
      {
        content: 'answer',
        response_metadata: { ...openaiOutput, __openai_responses_origin__: 'native' },
      },
      { langgraph_node: 'agent=agent' },
    );
    const response = visible('answer');
    await turn.append(response);
    expect(response.output).toHaveLength(2);
    const next = await session('X-Route: built-in');
    jest.restoreAllMocks();
    expect(() => next.restore(formatReplay(response.output), [], response.output)).not.toThrow();
  },
);

it('preserves signed model turns across JSON server tool execution and stored replay', async () => {
  const agent = { ...config, provider: 'anthropic', model: 'claude', endpoint: 'anthropic' };
  const state = createResponseReasoning(owner, agent, [agent], sharedText, {
    includeEncrypted: false,
    store: true,
  });
  const agg = createResponseAggregator();
  const events = createAggregatorEventHandlers(agg);
  const tool = { id: 'call_weather', name: 'weather', args: { town: 'Oslo' } };
  const block = { type: 'thinking', thinking: 'trusted reasoning', signature: 'signed-test-block' };
  const source = { langgraph_node: 'agent=agent' };
  const text = (id: string, value: string) =>
    events.on_message_delta.handle('', { id, delta: { content: [{ type: 'text', text: value }] } });
  text('step1', 'Checking the weather.');
  events.on_run_step.handle('', {
    id: 'step1',
    roundId: 'model-round-1',
    stepDetails: { type: 'tool_calls', tool_calls: [tool] },
  });
  const before = {
    content: [block, { type: 'text', text: 'Checking the weather.' }],
    tool_calls: [tool],
  };
  state.capture(before, source);
  events.on_chat_model_end.handle('', { output: before });
  events.on_tool_end.handle('', { tool_call_id: tool.id, output: 'sunny' });
  const calendar = { id: 'call_calendar', name: 'calendar', args: { day: 'today' } };
  events.on_run_step.handle('', {
    id: 'step2',
    roundId: 'model-round-2',
    stepDetails: { type: 'tool_calls', tool_calls: [calendar] },
  });
  events.on_chat_model_end.handle('', { output: { content: '', tool_calls: [calendar] } });
  events.on_tool_end.handle('', { tool_call_id: calendar.id, output: 'free' });
  text('step3', 'It is sunny.');
  events.on_chat_model_end.handle('', { output: { content: 'It is sunny.' } });
  const response = buildAggregatedResponse(
    { responseId: 'resp_saved', model: agent.id, createdAt: 1 },
    agg,
  );
  await state.append(response);
  const saved = projectStoredResponseMessage(response, 'root');
  const history = await loadForegroundResponseHistory(
    { conversationId: 'conversation', userId: owner.userId },
    {
      getMessages: async () => [
        {
          ...saved,
          messageId: response.id,
          conversationId: 'conversation',
          isCreatedByUser: false,
        },
      ],
    },
  );
  const { messages } = formatResponseMessages(history, new Set([tool.name, calendar.name]));
  state.restore(messages, history, []);
  expect(messages.map((m) => m.getType())).toEqual(['ai', 'tool', 'ai', 'tool', 'ai']);
  expect(messages[0].content).toEqual([block, { type: 'text', text: 'Checking the weather.' }]);
  expect((messages[0] as AIMessage).tool_calls).toEqual([expect.objectContaining(tool)]);
  expect((messages[2] as AIMessage).tool_calls).toEqual([expect.objectContaining(calendar)]);
  expect(messages[4].content).toEqual([{ type: 'text', text: 'It is sunny.' }]);
});

it.each([
  [258, 12],
  [10, 200_000],
])(
  'continues stored native history beyond the submitted budget (%i turns of %i bytes)',
  async (count, size) => {
    const messages: AIMessage[] = [];
    const history = await Promise.all(
      Array.from({ length: count }, async (_, i) => {
        const messageId = 'resp_' + i;
        const content = 'answer ' + i;
        messages.push(
          new AIMessage({ content, additional_kwargs: { sourceMessageId: messageId } }),
        );
        const state = context();
        state.capture(
          {
            content,
            response_metadata: {
              ...openaiOutput,
              __openai_responses_origin__: 'native',
              output: [
                { type: 'reasoning', id: 'rs_native_' + i, encrypted_content: 'x'.repeat(size) },
              ],
            },
          },
          { langgraph_node: 'agent=agent' },
        );
        const response = visible(content);
        await state.append(response);
        const item = response.output[1];
        if (item.type !== 'reasoning' || !item.encrypted_content)
          throw Error('Expected a sealed item');
        return {
          messageId,
          responseReasoning: [{ id: item.id, encrypted_content: item.encrypted_content }],
        };
      }),
    );
    const submitted = history.map((row) => ({
      type: 'reasoning' as const,
      ...row.responseReasoning[0],
    }));
    expect(() => context().restore(messages, [], submitted)).toThrow(ResponseReasoningError);
    context().restore(messages, history, []);
    expect(messages[0].additional_kwargs.reasoning).toBeUndefined();
    expect(messages[count - 1].additional_kwargs.reasoning).toMatchObject({
      id: 'rs_native_' + (count - 1),
    });
  },
);

it.each([
  ['one oversized field', 1, 512_001],
  ['cumulative bytes', 2, 270_000],
  ['too many items', 65, 1],
] as const)(
  'retains visible output and drops all optional carriers after %s',
  async (_kind, count, size) => {
    for (const includeEncrypted of [false, true]) {
      const session = createResponseReasoning(owner, config, [config], sharedText, {
        includeEncrypted,
        store: true,
      });
      const capture = (size: number) =>
        session.capture(
          {
            content: 'Visible answer',
            response_metadata: {
              ...openaiOutput,
              __openai_responses_origin__: 'native',
              output: [{ type: 'reasoning', id: 'rs_native', encrypted_content: 'x'.repeat(size) }],
            },
          },
          { langgraph_node: 'agent=agent' },
        );
      capture(10);
      for (let i = 0; i < count; i++) capture(size);
      capture(10);
      const aggregator = createResponseAggregator();
      aggregator.addText('Visible answer');
      const json = buildAggregatedResponse(
        { responseId: 'resp_test', model: 'agent', createdAt: 0 },
        aggregator,
      );
      const baseline = structuredClone(json.output);
      expect(JSON.stringify(baseline)).toContain('Visible answer');
      await session.append(json);
      expect(json.output).toEqual(baseline);
      expect(getPrivateResponseReasoning(json)).toEqual([]);
      const write = jest.fn();
      await session.append(json, {
        context: { responseId: 'resp_test', model: 'agent', createdAt: 0 },
        tracker: createResponseTracker(),
        res: { write } as unknown as ServerResponse,
      });
      expect(write).not.toHaveBeenCalled();
      expect(json.output).toEqual(baseline);
    }
  },
);

it('binds equal stateless answers to their issued public items across distinct user turns', async () => {
  const answer = (id: string) => ({
    id,
    type: 'message' as const,
    role: 'assistant' as const,
    status: 'completed' as const,
    content: [{ type: 'output_text' as const, text: '2', annotations: [], logprobs: [] }],
  });
  const capture = async (suffix: string, withItem = true) => {
    const session = context();
    session.capture(
      {
        content: '2',
        response_metadata: {
          ...openaiOutput,
          __openai_responses_origin__: 'native',
          output: ['a', 'b'].map((piece) => ({
            type: 'reasoning',
            id: 'rs_' + suffix + piece,
            encrypted_content: suffix + piece,
          })),
        },
      },
      { langgraph_node: 'agent=agent' },
    );
    const response = empty();
    if (withItem) response.output.push(answer('msg_' + suffix));
    await session.append(response);
    return JSON.parse(JSON.stringify(response.output)) as ResponsesBody['output'];
  };
  const user = { role: 'user' as const, content: 'a different question' };
  type Items = Parameters<typeof convertInputToMessages>[0];
  const replay = (input: Items) => {
    const history = formatResponseMessages(convertInputToMessages(input), new Set(), true, true);
    return context().prepareProviderPrompt(history.messages, [], input, undefined, false);
  };
  const [first, ...firstReceipts] = await capture('first');
  const [second, ...secondReceipts] = await capture('second');
  const valid = [first, ...firstReceipts, user, second, ...secondReceipts, user];
  expect(
    replay(valid).map(
      (message) =>
        (message.additional_kwargs.reasoning as { id?: string } | undefined)?.id ??
        message.getType(),
    ),
  ).toEqual(['rs_firsta', 'rs_firstb', 'human', 'rs_seconda', 'rs_secondb', 'human']);
  for (const altered of [
    [first, ...secondReceipts, user, second, ...firstReceipts],
    [first, ...firstReceipts, user, { ...second, id: first.id }, ...secondReceipts],
    [first, first, ...firstReceipts],
    [...firstReceipts, first],
    [first, user, ...firstReceipts],
    [answer('msg_other'), ...firstReceipts],
    [{ ...answer(first.id), content: 'edited' }, ...firstReceipts],
    [first, ...firstReceipts, firstReceipts[0]],
  ])
    expect(() => replay(altered)).toThrow(ResponseReasoningError);
  expect(await capture('missing', false)).toEqual([]);
  // The original record had no public item ID and used this deployment/transport binding.
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const id = 'rs_' + '0'.repeat(32);
  const target = hash(['openai', config.model, config.endpoint, null, null, [{}, {}, {}, {}, {}]]);
  const body = {
    anchor: hash('2'),
    expires: Math.floor(Date.now() / 1000) + 60,
    state: { kind: 'openai', id: 'rs_legacy', encrypted_content: 'legacy', stored: false },
  };
  const encrypted_content =
    'lc_reason_1.' +
    createPrivateTextCipher(key).seal(JSON.stringify(body), [
      'remote-responses-provider-reasoning-v1',
      owner.tenantId,
      owner.userId,
      config.id,
      target,
      id,
    ]);
  const legacy = { type: 'reasoning' as const, id, encrypted_content };
  expect(() => replay([first, legacy])).not.toThrow();
  expect(() => replay([first, user, second, legacy])).toThrow(ResponseReasoningError);
  const stored = new AIMessage({
    content: '2',
    additional_kwargs: { sourceMessageId: 'resp_old' },
  });
  context().restore([stored], [{ messageId: 'resp_old', responseReasoning: [legacy] }], []);
  expect(stored.additional_kwargs.reasoning).toMatchObject({ id: 'rs_legacy' });
});

describe('stored reasoning', () => {
  const id = 'rs_' + '0'.repeat(32);
  /** Tokens as servers issue them, valid until 2100. Each has to open while one may be in use. */
  const issued = {
    v1: 'v1:BQUFBQUFBQUFBQUF:p5Jj9aNXE3diHONZyLJyGA==:SiW6Dt1umPNy53kZxlEjHjoEqJ3LRLoWgE22G82Wuc8OwjtY4ouLc8RXawtP1JC4hHWfdGdKFc9+d2OoBuxvrsexaytMRqv1sg/OL+AMdZ74v5VnKb2BszoVtRaBz6xTsbVdi0HdobFc+TVGHlqSAtkKtdRWJuKkLICzfZFQD6jX30BLZhwN618fa53C1+oWPGfE37zADx5tpf79BwuUaiPHnSnD2qRe03SMmsRyGnXwu1e4nels',
    v2: 'v2:BgYGBgYGBgYGBgYG:yFDoTk+Nv8QdbTC0mYexig==:thx8r+ZKtLWqPjrYtI5cGNEEfn1K7hG4XEBcgym06iZP4oqWI4+q5DfPYGQ33nczicvXZ086eCyB49qoYMO5aKnz9EKE7O8L5EQ1S01dIVv2tBqKQw4gdGcOobQKtCMgM5NlUQMWjE2qaeyuQOZtZaMrSXSGOeAr4VItsgDvPpJCDJB32csVl0hlj8gju2JOay3TT0xHuAnFA4XspD9uQw9xHlZwNKorgSetM38sWDOeCk4XBTiU',
  };
  const ownKey = (byte = 0x5c) => derivePurposeKey(Buffer.alloc(32, byte), 'responses');
  const textWith = (findKey: () => Promise<Buffer | undefined>) => {
    const text = createOwnerText(key, { find: findKey, make: findKey });
    if (!text) throw new Error('Expected a usable key');
    return text;
  };
  const token = (version: keyof typeof issued) => ({
    type: 'reasoning' as const,
    id,
    encrypted_content: 'lc_reason_1.' + issued[version],
  });
  const answer = () =>
    new AIMessage({ content: '2', additional_kwargs: { sourceMessageId: 'resp_old' } });
  const open = async (
    findKey: () => Promise<Buffer | undefined>,
    history: Parameters<typeof unlockResponseReasoning>[1],
    input: Parameters<typeof unlockResponseReasoning>[2] = [],
    agent = config,
  ) => {
    const text = await unlockResponseReasoning(textWith(findKey), history, input);
    const message = answer();
    const policy = { includeEncrypted: true, store: false };
    createResponseReasoning(owner, agent, [agent], text, policy).restore(
      [message],
      history,
      input ?? [],
    );
    return message.additional_kwargs.reasoning;
  };
  const row = (version: keyof typeof issued) => [
    { messageId: 'resp_old', responseReasoning: [token(version)] },
  ];

  it.each([
    ['v1', 0],
    ['v2', 1],
  ] as const)('opens in %s, with %i reads of the own key', async (version, reads) => {
    const findKey = jest.fn(async () => ownKey());
    await expect(open(findKey, row(version))).resolves.toMatchObject({ id: 'rs_fixed' });
    expect(findKey).toHaveBeenCalledTimes(reads);
    await expect(
      open(findKey, row(version), [], { ...config, id: 'other' }),
    ).resolves.toBeUndefined();
  });

  it.each(['v1', 'v2'] as const)('opens in %s where the caller brings it back', async (version) => {
    const input = [
      {
        type: 'message' as const,
        role: 'assistant' as const,
        content: [{ type: 'output_text' as const, text: '2', annotations: [], logprobs: [] }],
      },
      token(version),
    ];
    const text = await unlockResponseReasoning(
      textWith(async () => ownKey()),
      [],
      input,
    );
    const history = formatReplay(input);
    createResponseReasoning(owner, config, [config], text, {
      includeEncrypted: true,
      store: false,
    }).restore(history, [], input);
    expect(history[0].additional_kwargs.reasoning).toMatchObject({ id: 'rs_fixed' });
  });

  it('leaves out what the key of another person, or none, does not open', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation();
    await expect(open(async () => ownKey(0x11), row('v2'))).resolves.toBeUndefined();
    await expect(open(async () => undefined, row('v2'))).resolves.toBeUndefined();
    warn.mockRestore();
  });

  it('is not given up where the key cannot be read now', async () => {
    const away = () => Promise.reject(new Error('database away'));
    await expect(open(away, row('v2'))).rejects.toThrow('database away');
  });

  const capture = async (text: OwnerText, content?: string) => {
    const state = createResponseReasoning(owner, config, [config], await text.unlock([]), {
      includeEncrypted: true,
      store: true,
    });
    const response = visible('answer');
    if (content) {
      const output = { ...openaiOutput, __openai_responses_origin__: 'native' };
      state.capture({ content, response_metadata: output }, { langgraph_node: 'agent=agent' });
    }
    await state.append(response);
    return response;
  };

  it('is issued as v2, with a key that is asked for once and only with reasoning', async () => {
    const make = jest.fn(async () => ownKey());
    const text = createOwnerText(key, { find: make, make });
    if (!text) throw new Error('Expected a usable key');
    await capture(text);
    expect(make).not.toHaveBeenCalled();
    const response = await capture(text, 'answer');
    expect(JSON.stringify(response.output)).toContain('"lc_reason_1.v2:');
    expect(make).toHaveBeenCalledTimes(1);
  });

  it('is left out, and the answer stays, where its key cannot be had', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation();
    const response = await capture(createKeylessText(), 'answer');
    expect(response.output).toEqual([expect.objectContaining({ type: 'message' })]);
    expect(response[responsePrivateReasoning]).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
