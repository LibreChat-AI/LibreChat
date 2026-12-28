import winston from 'winston';
import { Writable } from 'node:stream';
import { ChatOpenAI } from '@librechat/agents/llm/openai';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import { logger, baseLogFormat, jsonTruncateFormat, tenantStorage } from '@librechat/data-schemas';
import {
  decideDestinationWrite,
  FileSources,
  outputProtectionSchema,
  setPiiRegexProgramSizer,
} from 'librechat-data-provider';
import {
  CalculatorToolDefinition,
  createContentAggregator,
  GraphEvents,
  formatAgentMessages,
  Providers,
  Run,
  ToolResultProtectionError,
} from '@librechat/agents';
import type { ContentAggregator, EventHandler, ToolExecuteBatchRequest } from '@librechat/agents';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import {
  createTerminalRunErrorObserver,
  getUserFacingRequestError,
} from '~/agents/failures/terminal';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { createToolExecuteHandler } from '~/agents/handlers';
import { protectCalculatorHandler } from './calculator';
import { BoundedCalculator } from '~/tools/calculator';
import { getPiiRegexProgramSize } from './programSize';
import { createRun } from '~/agents/run';

jest.mock('librechat-data-provider', () => {
  const actual =
    jest.requireActual<typeof import('librechat-data-provider')>('librechat-data-provider');
  return { ...actual, decideDestinationWrite: jest.fn(actual.decideDestinationWrite) };
});

const decide = jest.mocked(decideDestinationWrite);
const actual =
  jest.requireActual<typeof import('librechat-data-provider')>(
    'librechat-data-provider',
  ).decideDestinationWrite;

const canary = 'synthetic private marker';
const toolText = {
  timeoutMs: 5_000,
  maxCharacters: 80,
  starterPatterns: [],
  customPatterns: [{ id: 'canary', label: 'Canary', regex: canary }],
};
const outputProtection = { version: 1 as const, toolText };
const definition = {
  name: CalculatorToolDefinition.name,
  description: CalculatorToolDefinition.description,
  parameters: { ...CalculatorToolDefinition.schema, required: ['input'] },
};
const agent = {
  id: 'agent_calculator',
  name: 'Calculator',
  provider: Providers.OPENAI,
  description: '',
  avatar: null,
  created_at: 0,
  model: 'gpt-4o-mini',
  model_parameters: {
    model: 'gpt-4o-mini',
    apiKey: 'test-key',
    useResponsesApi: false,
    temperature: null,
    maxContextTokens: null,
    max_context_tokens: null,
    max_output_tokens: null,
    top_p: null,
    frequency_penalty: null,
    presence_penalty: null,
  },
  toolDefinitions: [definition],
  toolRegistry: new Map([[definition.name, { ...definition, toolType: 'builtin' as const }]]),
};
const call = { id: 'call_calc', name: definition.name, args: { input: '6 * 7' } };

beforeAll(() => setPiiRegexProgramSizer(getPiiRegexProgramSize));

beforeEach(() => {
  decide.mockReset().mockImplementation(actual);
});

async function fixture(
  overrides: Partial<Parameters<typeof createRun>[0]> = {},
  manager?: GenerationJobManagerClass,
  loader = jest.fn(async () => ({ loadedTools: [new BoundedCalculator()] })),
) {
  const controller = new AbortController();
  const { messages } = formatAgentMessages([
    { role: 'user', content: 'Please calculate the answer.' },
  ]);
  expect(messages[0].content).toEqual([{ type: 'text', text: 'Please calculate the answer.' }]);
  const toolEndCallback = jest.fn();
  const handler = createToolExecuteHandler({ loadTools: loader, toolEndCallback });
  const event = jest.fn();
  const { contentParts, aggregateContent } = createContentAggregator();
  const streamId = 'calculator-output';
  if (manager != null) {
    const job = await manager.createJob(streamId, 'owner', streamId);
    manager.setContentParts(
      streamId,
      contentParts as NonNullable<(typeof contentParts)[number]>[],
      job.createdAt,
    );
  }
  const capture: EventHandler = {
    handle: async (eventName, data) => {
      const payload = { event: eventName, data } as Parameters<ContentAggregator>[0];
      event(payload);
      aggregateContent(payload);
      await manager?.emitChunk(streamId, { event: payload.event, data: { ...payload.data } });
    },
  };
  const run = await createRun({
    agents: [agent],
    messages,
    signal: controller.signal,
    interactiveAssistant: true,
    tokenCounter: () => 1,
    appConfig: {
      fileStrategy: FileSources.local,
      imageOutputType: 'png',
      config: { outputProtection },
    },
    customHandlers: {
      [GraphEvents.ON_TOOL_EXECUTE]: handler,
      [GraphEvents.TOOL_END]: { handle: toolEndCallback },
      [GraphEvents.ON_RUN_STEP]: capture,
      [GraphEvents.ON_RUN_STEP_DELTA]: capture,
      [GraphEvents.ON_RUN_STEP_COMPLETED]: capture,
    },
    ...overrides,
  });
  run.Graph!.overrideTestModel(['', 'Calculation complete.'], 1, [{ ...call, type: 'tool_call' }]);
  const model = run.Graph!.overrideModel as BaseChatModel;
  const modelStream = jest.spyOn(model, '_streamResponseChunks');
  return {
    run,
    loader,
    handler,
    event,
    toolEndCallback,
    controller,
    modelStream,
    contentParts,
    resume: () => manager?.getResumeState(streamId),
    stream: () => run.processStream({ messages }, { version: 'v2', signal: controller.signal }),
  };
}

it('admits only a single block-only output policy', () => {
  expect(outputProtectionSchema.safeParse(outputProtection).success).toBe(true);
  for (const invalid of [
    { version: 1 },
    { version: 2, toolText },
    { version: 1, toolText, assistantText: { timeoutMs: 10 } },
    { version: 1, toolText: { ...toolText, action: 'audit' } },
    { version: 1, toolText: { ...toolText, toolNames: ['other'] } },
  ])
    expect(outputProtectionSchema.safeParse(invalid).success).toBe(false);
});

it('releases approved text to model reuse, events, and the job snapshot only after inspection', async () => {
  const manager = new GenerationJobManagerClass();
  manager.configure({
    jobStore: new InMemoryJobStore(),
    eventTransport: new InMemoryEventTransport(),
    isRedis: false,
  });
  manager.initialize();
  try {
    const { run, stream, resume, loader, toolEndCallback, event, modelStream, contentParts } =
      await fixture({}, manager);
    const invoke = jest.spyOn(BoundedCalculator.prototype, '_call');
    const policy = run.Graph!.toolResultProtection!;
    const inspect = policy.inspect;
    let start!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      finish = resolve;
    });
    jest.spyOn(policy, 'inspect').mockImplementationOnce(async (input) => {
      start();
      await hold;
      return inspect(input);
    });
    const pending = stream();
    try {
      await Promise.race([started, pending]);
      expect(modelStream).toHaveBeenCalledTimes(1);
      expect(decide).not.toHaveBeenCalled();
      expect(JSON.stringify(event.mock.calls)).not.toContain('"output":"42"');
      expect(JSON.stringify(await resume())).not.toContain('"output":"42"');
    } finally {
      finish();
      await pending;
    }
    expect(decide).toHaveBeenCalledWith(
      expect.objectContaining({ destination: 'tool_result', scope: 'run' }),
      expect.objectContaining({ proof: 'clean' }),
    );
    expect(loader).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(toolEndCallback).not.toHaveBeenCalled();
    expect(JSON.stringify(event.mock.calls)).toContain('"output":"42"');
    expect(JSON.stringify(event.mock.calls)).toContain(call.id);
    expect(JSON.stringify(contentParts)).toContain('"output":"42"');
    expect(JSON.stringify(await resume())).toContain('"output":"42"');
    expect(modelStream).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(modelStream.mock.calls[1][0])).toContain('42');
  } finally {
    await manager.destroy();
  }
});

it.each([
  ['blocked', canary],
  ['blocked', ''],
  ['unsupported', '[1, 2]'],
  ['overflow', 'a'.repeat(81)],
] as const)('withholds %s results before any completion or model reuse', async (code, text) => {
  const { stream, toolEndCallback, event, modelStream } = await fixture();
  const invoke = jest.spyOn(BoundedCalculator.prototype, '_call').mockResolvedValue(text);
  await expect(stream()).rejects.toMatchObject({ code });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(toolEndCallback).not.toHaveBeenCalled();
  if (text !== '') expect(JSON.stringify(event.mock.calls)).not.toContain(text);
  expect(JSON.stringify(event.mock.calls)).not.toContain('"output":');
  expect(modelStream).toHaveBeenCalledTimes(1);
  expect(decide).not.toHaveBeenCalled();
});

it.each(['missing', 'audit_only', 'wrong_run', 'stale_write'] as const)(
  'withholds a clean result with %s evidence and admits a fresh run',
  async (reason) => {
    const { stream, toolEndCallback, contentParts, modelStream } = await fixture();
    decide.mockImplementationOnce((write, evidence) => {
      if (reason === 'missing' || evidence == null) return actual(write);
      if (reason === 'audit_only') return actual(write, { ...evidence, proof: 'audit_only' });
      const binding =
        reason === 'wrong_run'
          ? { ...evidence.binding, scopeId: 'wrong-run' }
          : { ...evidence.binding, writeId: 'old-write' };
      return actual(write, { ...evidence, binding });
    });
    await expect(stream()).rejects.toMatchObject({ code: 'blocked' });
    expect(modelStream).toHaveBeenCalledTimes(1);
    expect(toolEndCallback).not.toHaveBeenCalled();
    expect(JSON.stringify(contentParts)).not.toContain('"output":"42"');

    const fresh = await fixture();
    await fresh.stream();
    expect(fresh.modelStream).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(fresh.contentParts)).toContain('"output":"42"');
    expect(decide).toHaveBeenCalledTimes(2);
    expect(decide.mock.calls[1][0].binding.writeId).not.toBe(
      decide.mock.calls[0][0].binding.writeId,
    );
  },
);

it('withholds a run under another tenant and permits a fresh run under its owner', async () => {
  const scope = { tenantId: 'tenant-a', runId: 'calculator-run' };
  const blocked = await tenantStorage.run({ tenantId: 'tenant-a' }, () => fixture(scope));
  const fresh = await tenantStorage.run({ tenantId: 'tenant-a' }, () => fixture(scope));
  const denied = tenantStorage.run({ tenantId: 'tenant-b' }, () => blocked.stream());
  const allowed = tenantStorage.run({ tenantId: 'tenant-a' }, () => fresh.stream());
  await Promise.all([expect(denied).rejects.toMatchObject({ code: 'blocked' }), allowed]);

  expect(blocked.modelStream).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(blocked.contentParts)).not.toContain('"output":"42"');
  expect(fresh.modelStream).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(fresh.contentParts)).toContain('"output":"42"');
  expect(decide).toHaveBeenCalledWith(
    expect.objectContaining({ binding: expect.objectContaining({ tenantId: 'tenant-a' }) }),
    expect.objectContaining({ binding: expect.objectContaining({ tenantId: 'tenant-b' }) }),
  );
});

it('leaves unprotected calculator results on the existing path', async () => {
  const { stream, contentParts, modelStream } = await fixture({
    appConfig: { fileStrategy: FileSources.local, imageOutputType: 'png', config: {} },
  });
  jest.spyOn(BoundedCalculator.prototype, '_call').mockResolvedValue(canary);
  await stream();
  expect(decide).not.toHaveBeenCalled();
  expect(JSON.stringify(contentParts)).toContain(canary);
  expect(modelStream).toHaveBeenCalledTimes(2);
});

it('does not fall back when the SDK inspector is unavailable or times out', async () => {
  for (const code of ['unavailable', 'timeout'] as const) {
    const { run, stream, event, modelStream } = await fixture({
      appConfig: {
        fileStrategy: FileSources.local,
        imageOutputType: 'png',
        config: { outputProtection: { version: 1, toolText: { ...toolText, timeoutMs: 50 } } },
      },
    });
    const policy = run.Graph!.toolResultProtection!;
    const inspect = jest.spyOn(policy, 'inspect').mockImplementation(() => {
      if (code === 'unavailable') throw new Error(canary);
      return new Promise(() => {});
    });
    await expect(stream()).rejects.toMatchObject({ code });
    expect(inspect).toHaveBeenCalledTimes(1);
    inspect.mockRestore();
    expect(JSON.stringify(event.mock.calls)).not.toContain('"output":"42"');
    expect(modelStream).toHaveBeenCalledTimes(1);
  }
});

it('does not publish tool exceptions and sends a separate stable error code', async () => {
  const { stream, toolEndCallback, event } = await fixture();
  const invoke = jest
    .spyOn(BoundedCalculator.prototype, '_call')
    .mockRejectedValue(new Error(canary));
  const error: unknown = await stream().catch((error) => error);
  expect(error).toBeInstanceOf(ToolResultProtectionError);
  expect(error).toMatchObject({ code: 'unavailable' });
  expect(getUserFacingRequestError('fallback', error as Error)).toBe(
    '{"type":"tool_output_withheld"}',
  );
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(toolEndCallback).not.toHaveBeenCalled();
  expect(JSON.stringify(event.mock.calls)).not.toContain(canary);
});

it('serializes only safe terminal diagnostics after a protected calculator failure', async () => {
  const body = 'synthetic calculator error body';
  const stack = 'synthetic calculator stack';
  const failure = Object.assign(new Error(body), {
    stack,
    response: { status: 502, data: { result: canary, error: body } },
    cause: { details: [{ output: canary, stack }] },
  });
  const invoke = jest.spyOn(BoundedCalculator.prototype, '_call').mockRejectedValue(failure);
  const source = '[Protected calculator fixture]';
  const observer = createTerminalRunErrorObserver({ logger, source, protectionEnabled: true });
  const lines: string[] = [];
  const capture = new winston.transports.Stream({
    stream: new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    }),
    format: winston.format.combine(baseLogFormat, jsonTruncateFormat(), winston.format.json()),
  });
  const requestId = 'calculator-terminal-request';
  const { stream, loader, toolEndCallback, event, modelStream, controller } = await fixture({
    modelCallbacks: [observer.modelCallback],
  });

  const silenced = logger.transports.map((transport) =>
    jest.replaceProperty(transport, 'silent', true),
  );
  logger.add(capture);
  try {
    const error = await tenantStorage.run({ requestId }, () =>
      stream().catch((error: unknown) => {
        observer.log(error, controller.signal);
        return error;
      }),
    );
    expect(error).toBeInstanceOf(ToolResultProtectionError);
    expect(error).toMatchObject({ code: 'unavailable' });
    expect(observer.getUserFacingError(error, () => 'fallback')).toBe(
      '{"type":"tool_output_withheld"}',
    );
  } finally {
    logger.remove(capture);
    for (const property of silenced) property.restore();
  }

  const output = lines.join('');
  expect({
    result: output.includes(canary),
    body: output.includes(body),
    stack: output.includes(stack),
  }).toEqual({ result: false, body: false, stack: false });
  const terminal = lines
    .map((line) => JSON.parse(line))
    .filter((record) => record.message === `${source} Error:`);
  expect(terminal).toEqual([
    {
      level: 'error',
      message: `${source} Error:`,
      type: 'Error',
      requestId,
      request_id: requestId,
      timestamp: expect.any(String),
    },
  ]);
  expect(loader).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(modelStream).toHaveBeenCalledTimes(1);
  expect(toolEndCallback).not.toHaveBeenCalled();
  expect(JSON.stringify(event.mock.calls).includes(canary)).toBe(false);
});

it('does not execute the same call after rejection or publish a late result after Stop', async () => {
  const controller = new AbortController();
  const loader = jest.fn(async () => ({ loadedTools: [new BoundedCalculator()] }));
  const handler = protectCalculatorHandler(
    createToolExecuteHandler({ loadTools: loader }),
    agent.id,
    controller.signal,
  );
  let finish!: (value: string) => void;
  let start!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const invoke = jest.spyOn(BoundedCalculator.prototype, '_call').mockImplementation(() => {
    start();
    return new Promise<string>((resolve) => {
      finish = resolve;
    });
  });
  const batch: ToolExecuteBatchRequest = {
    agentId: agent.id,
    toolCalls: [call],
    resolve: jest.fn(),
    reject: jest.fn(),
    onResult: jest.fn(),
  };
  const first = handler.handle(GraphEvents.ON_TOOL_EXECUTE, batch);
  await started;
  await handler.handle(GraphEvents.ON_TOOL_EXECUTE, batch);
  expect(batch.reject).toHaveBeenNthCalledWith(1, expect.objectContaining({ code: 'unsupported' }));
  controller.abort();
  finish(canary);
  await first;
  expect(batch.reject).toHaveBeenNthCalledWith(2, expect.objectContaining({ code: 'cancelled' }));
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(batch.resolve).not.toHaveBeenCalled();
  expect(batch.onResult).not.toHaveBeenCalled();
});

it.each([
  { interactiveAssistant: false },
  { agents: [{ ...agent, provider: Providers.GOOGLE }] },
  {
    agents: [{ ...agent, model_parameters: { ...agent.model_parameters, useResponsesApi: true } }],
  },
  { eventActorCheckpointing: true },
  { messages: [new HumanMessage('First'), new HumanMessage('Second')] },
  { messages: [new HumanMessage({ content: [] })] },
  {
    messages: [
      new HumanMessage({
        content: [
          { type: 'text', text: 'Calculate this.' },
          { type: 'image_url', image_url: 'https://example.invalid/image.png' },
        ],
      }),
    ],
  },
  {
    messages: [
      new HumanMessage({
        content: [{ type: 'text', text: 'Calculate this.', metadata: { source: 'unexpected' } }],
      }),
    ],
  },
  { agents: [{ ...agent, toolDefinitions: [...agent.toolDefinitions, { name: 'other' }] }] },
  { agents: [{ ...agent, backgroundToolNames: ['calculator'] }] },
  {
    agents: [
      {
        ...agent,
        toolRegistry: new Map([[definition.name, { ...definition, toolType: 'mcp' as const }]]),
      },
    ],
  },
])('rejects unadmitted topology before creating a run ($#)', async (overrides) => {
  await expect(fixture(overrides)).rejects.toMatchObject({ code: 'unsupported' });
});

const self = { ...agent, subagents: { enabled: true, allowSelf: true } };
const child = { ...agent, id: 'agent_child', name: 'Child' };

describe('required calculator protection with child topology', () => {
  it.each([
    ['enabled subagents', self],
    ['resolved child configs', { ...agent, subagentAgentConfigs: [child] }],
    ['handoff edges', { ...agent, edges: [{ from: agent.id, to: child.id, edgeType: 'handoff' }] }],
  ] satisfies [string, Parameters<typeof createRun>[0]['agents'][number]][])(
    'refuses %s before SDK creation or execution and admits a fresh calculator run',
    async (_name, root) => {
      const create = jest.spyOn(Run, 'create');
      const unexpected = () => {
        throw new Error('Unexpected provider call in calculator fixture');
      };
      const provider = jest
        .spyOn(ChatOpenAI.prototype, '_streamResponseChunks')
        .mockImplementation(unexpected);
      const generate = jest.spyOn(ChatOpenAI.prototype, '_generate').mockImplementation(unexpected);
      const loader = jest.fn(async () => ({ loadedTools: [new BoundedCalculator()] }));
      const calculate = jest.spyOn(BoundedCalculator.prototype, '_call');

      const refused = fixture({ agents: [root] }, undefined, loader);
      await expect(refused).rejects.toBeInstanceOf(ToolResultProtectionError);
      await expect(refused).rejects.toMatchObject({ code: 'unsupported' });
      expect(create).not.toHaveBeenCalled();
      expect(provider).not.toHaveBeenCalled();
      expect(generate).not.toHaveBeenCalled();
      expect(loader).not.toHaveBeenCalled();
      expect(calculate).not.toHaveBeenCalled();

      const fresh = await fixture();
      await fresh.stream();
      expect(create).toHaveBeenCalledTimes(1);
      expect(fresh.modelStream).toHaveBeenCalledTimes(2);
      expect(fresh.loader).toHaveBeenCalledTimes(1);
      expect(loader).not.toHaveBeenCalled();
      expect(calculate).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(fresh.contentParts)).toContain('"output":"42"');
    },
  );

  it('admits the enabled subagent topology when calculator protection is off', async () => {
    const create = jest.spyOn(Run, 'create');
    const { run } = await fixture({
      agents: [self],
      appConfig: { fileStrategy: FileSources.local, imageOutputType: 'png', config: {} },
    });

    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        graphConfig: expect.objectContaining({
          agents: [
            expect.objectContaining({
              subagentConfigs: expect.arrayContaining([expect.objectContaining({ self: true })]),
            }),
          ],
        }),
      }),
    );
    expect(run.Graph?.toolResultProtection).toBeUndefined();
  });
});
