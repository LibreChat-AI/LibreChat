import mongoose from 'mongoose';
import { createServer } from 'http';
import { StepEvents } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods } from '@librechat/data-schemas';
import { AIMessage, HumanMessage } from '@librechat/agents/langchain/messages';
import { GraphEvents, StepTypes, captureGeminiReplayParts } from '@librechat/agents';
import type { MessageContentComplex, SubagentExecutionContext } from '@librechat/agents';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { AddressInfo } from 'net';
import type { RemoteRun, RemoteRunParams, RemoteRunStep, UsageSettlement } from './run';
import type { RemoteAgentDeps, RemoteAgentServices, RemoteToolContext } from './ports';
import type { CodeExecutionContext } from '../execution';
import type { KeptCallFlows } from '~/mcp/kept';
import type { RemoteRunSetup } from './setup';
import type { createRun } from '../run';
import { createRemoteRun, createRemoteToolOptions, createRemoteUsageSettlement } from './run';
import { countFormattedMessageTokens, createCachedTokenCounter } from '../client';
import { createSubagentUsageSink, recordFallbackTokenUsage } from '../usage';
import { getBalanceConfig, getTransactionsConfig } from '~/app/config';
import { createRemoteExecutionContext } from '../authority/context';
import { captureTrigger } from '../authority/trigger';
import { getSafeErrorMetadata } from '~/utils/errors';
import { updateChatTurnState } from '../chat/state';
import { resolveRecursionLimit } from '../config';
import { createSafeUser } from '~/utils/env';
import { createUsageMeter } from '../meter';
import { createLiveAnswer } from './live';
import { answerTasks } from './preview';

type RunInput = { customHandlers: RemoteRunParams['handlers'] };

const agent = { id: 'agent-1', provider: 'openAI' } as RemoteRunStep['agent'];
const usage = [{ input_tokens: 3, output_tokens: 2 }] as RemoteRunParams['collectedUsage'];
const deps = { db: { spendTokens: jest.fn() } } as unknown as RemoteAgentDeps;

/** Settles with `settle`, and charges nothing before the end. */
const settling = (settle: UsageSettlement['settle'] = async () => undefined): UsageSettlement => ({
  settle,
  sink: (collect) => collect,
  handlers: (handlers) => handlers,
});

function createServices(): jest.Mocked<RemoteAgentServices> {
  return {
    user: { id: 'user-1', role: 'USER', password: 'secret' },
    appConfig: {
      endpoints: {
        agents: {
          backgroundTasks: { ordinaryToolCancellation: true, completionResultMaxChars: 9 },
        },
      },
    },
    isGranted: () => true,
    isTemporary: () => false,
    loadTools: jest.fn(async () => ({ loadedTools: [] })),
    enrichTools: jest.fn(({ result }) => result),
    provisionFiles: jest.fn(),
  } as unknown as jest.Mocked<RemoteAgentServices>;
}

function createStep(
  { job }: Pick<RemoteRunStep, 'job'> = {},
  { signal } = new AbortController(),
): RemoteRunStep & { tracked: unknown[] } {
  const tracked: unknown[] = [];
  return {
    runId: 'run-1',
    agent,
    principal: { userId: 'user-1', tenantId: 'tenant-1' } as RemoteRunStep['principal'],
    execution: {
      signal,
      isOver: async () => false,
      live: createLiveAnswer({
        manager: {
          emitChunk: async () => {},
          setContentParts: () => {},
          flushCoalescedStreamBuffers: async () => {},
          releaseContentParts: () => {},
        },
        runId: 'run-1',
        createdAt: 1,
      }),
      continueAnswer: () => {},
      track: (write) => {
        tracked.push(write);
        return write;
      },
    },
    runtime: { requestBody: {}, turnStartedAt: 1000 },
    executionContext: { unattended: true } as RemoteRunStep['executionContext'],
    conversationId: 'conversation-1',
    requestBody: { messageId: 'run-1' },
    setup: {
      primaryConfig: { id: 'agent-1', model: 'gpt-4' },
      runAgents: [{ id: 'agent-1' }],
      agentToolContexts: new Map(),
      getToolContext: () => ({ agent }),
    } as unknown as RemoteRunSetup,
    logPrefix: '[Test]',
    job,
    tracked,
  };
}

async function startRun(
  step: RemoteRunStep,
  processRun: () => Promise<undefined>,
  settle: UsageSettlement['settle'],
  options?: RemoteRunParams['options'],
  getInterrupt: () => object | undefined = () => undefined,
) {
  const graph = { processStream: processRun, getInterrupt } as unknown as RemoteRun['run'];
  const createRun = jest.fn(async () => graph);
  const services = createServices();
  const run = await createRemoteRun(
    {
      ...step,
      messages: [],
      handlers: {},
      collectedUsage: usage,
      options,
      settlement: settling(settle),
    },
    services,
    {
      createRun,
      createSafeUser,
      getSafeErrorMetadata,
      resolveRecursionLimit,
      createSubagentUsageSink,
      createCachedTokenCounter,
    },
  );
  return { run, createRun };
}

describe('createRemoteRun', () => {
  it.each([
    ['completed', false, undefined],
    ['failed', false, new Error('provider down')],
    ['stopped', true, new Error('aborted')],
  ] as const)('settles a run once as %s', async (outcome, aborted, error) => {
    const controller = new AbortController();
    const step = createStep({}, controller);
    const settled = Promise.resolve();
    const settleUsage = jest.fn(() => settled);
    const { run } = await startRun(
      step,
      async () => {
        if (aborted) controller.abort();
        if (error) throw error;
        return undefined;
      },
      settleUsage,
    );

    expect(settleUsage).not.toHaveBeenCalled();
    await expect(run.execute().catch((failure) => failure)).resolves.toBe(error);

    expect(settleUsage.mock.calls).toEqual([[outcome, undefined]]);
    expect(step.tracked).toEqual([settled]);
  });

  it.each([
    ['ends', undefined, undefined, 1, 0],
    ['fails', undefined, new Error('provider down'), 1, 0],
    ['pauses', { reason: 'approval' }, undefined, 0, 1],
  ])(
    'hands the run its background tasks, and settles them once it %s',
    async (_, interrupt, error, cancelled, kept) => {
      const tasks = {
        hook: jest.fn(),
        hookMs: 1_000,
        isOpen: jest.fn(),
        finish: jest.fn(),
        cancel: jest.fn(),
        keepUntil: jest.fn(),
      };
      const { run, createRun } = await startRun(
        { ...createStep(), tasks },
        async () => {
          if (error) throw error;
          return undefined;
        },
        async () => undefined,
        undefined,
        () => interrupt,
      );
      expect(createRun).toHaveBeenCalledWith(expect.objectContaining({ runEnd: tasks }));
      await run.execute().catch(() => undefined);
      expect(tasks.cancel).toHaveBeenCalledTimes(cancelled);
      expect(tasks.keepUntil).toHaveBeenCalledTimes(kept);
    },
  );

  it('reports whether the run thinks, uses tools or writes, and still passes reasoning on', async () => {
    const reasoned = jest.fn();
    const preview = { update: jest.fn(), report: jest.fn(), close: jest.fn() };
    const createRun = jest.fn(async () => ({}) as unknown as RemoteRun['run']);
    await createRemoteRun(
      {
        ...createStep(),
        messages: [],
        handlers: { on_reasoning_delta: { handle: reasoned } },
        collectedUsage: [],
        settlement: settling(),
        preview,
      },
      createServices(),
      {
        createRun,
        createSafeUser,
        getSafeErrorMetadata,
        resolveRecursionLimit,
        createSubagentUsageSink,
        createCachedTokenCounter,
      },
    );
    const [[{ customHandlers }]] = createRun.mock.calls as unknown as [[RunInput]];
    const emit = (event: string, data: object) =>
      customHandlers?.[event].handle(event, data as never);
    const step = (id: string, index: number, stepDetails: object) =>
      emit('on_run_step', { id, index, type: 'x', stepDetails });
    const reports = () => preview.report.mock.calls.map(([activity]) => activity);

    step('message', 0, { type: 'message_creation', message_creation: { message_id: 'm' } });
    emit('on_message_delta', { id: 'message', delta: { content: [{ type: 'text', text: '' }] } });
    expect(reports()).toEqual([]);
    emit('on_reasoning_delta', {
      id: 'message',
      delta: { content: [{ type: 'think', think: 'Hmm' }] },
    });
    step('tool', 1, { type: 'tool_calls', tool_calls: [{ id: 'call', name: 'search', args: '' }] });
    emit('on_message_delta', { id: 'message', delta: { content: [{ type: 'text', text: 'Hi' }] } });
    expect(reports()).toEqual(['thinking', 'tools', 'writing']);
    expect(reasoned).toHaveBeenCalledTimes(1);
  });

  it('measures the prompt and the answer of a stopped run, and no run stopped before it began', async () => {
    const controller = new AbortController();
    const step = createStep({}, controller);
    const written = jest.fn();
    const settleUsage = jest.fn<Promise<unknown>, Parameters<UsageSettlement['settle']>>(
      async () => undefined,
    );
    let handlers: RemoteRunParams['handlers'];
    const run = await createRemoteRun(
      {
        ...step,
        messages: [new HumanMessage('Hi')],
        handlers: { on_message_delta: { handle: written } },
        collectedUsage: [],
        settlement: settling(settleUsage),
        processRun: async () => {
          const emit = (event: string, data: object) =>
            handlers?.[event].handle(event, data as never);
          const call = { id: 'call', name: 'search', args: '{"query":"all the words"}' };
          emit('on_run_step', {
            id: 'tool',
            index: 0,
            stepDetails: { type: 'tool_calls', tool_calls: [call] },
          });
          emit('on_run_step_completed', {
            result: {
              id: 'tool',
              index: 0,
              type: 'tool_call',
              tool_call: { ...call, output: 'Nothing found' },
            },
          });
          emit('on_run_step', {
            id: 'text',
            index: 1,
            stepDetails: { type: 'message_creation', message_creation: { message_id: 'm' } },
          });
          for (const text of ['Half an ', 'answer']) {
            emit('on_message_delta', {
              id: 'text',
              delta: { content: [{ type: 'text', text }] },
            });
          }
          controller.abort();
          throw new Error('aborted');
        },
      },
      createServices(),
      {
        createRun: async (params) => {
          handlers = params.customHandlers;
          return {} as RemoteRun['run'];
        },
        createSafeUser,
        getSafeErrorMetadata,
        resolveRecursionLimit,
        createSubagentUsageSink,
        createCachedTokenCounter: async () => () => 7,
      },
    );

    await expect(run.execute()).rejects.toThrow('aborted');
    expect(written).toHaveBeenCalledTimes(2);
    expect(settleUsage.mock.calls[0][1]?.()).toEqual({
      promptTokens: 7,
      completionTokens: countFormattedMessageTokens(
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_call',
              tool_call: {
                name: 'search',
                args: '{"query":"all the words"}',
                output: 'Nothing found',
              },
            },
            { type: 'text', text: 'Half an answer' },
          ],
        },
        'o200k_base',
      ),
    });

    await expect(run.execute()).rejects.toThrow('aborted');
    expect(settleUsage.mock.calls[1]).toStrictEqual(['stopped', undefined]);
  });

  describe('when the provider reports no usage', () => {
    const call = { id: 'call', name: 'search', args: '{"query":"all the words"}' };
    const count = (...content: object[]) =>
      countFormattedMessageTokens({ role: 'assistant', content } as never, 'o200k_base');

    /** Runs one request to its end and returns what it was charged. */
    async function charge({
      text,
      resumed = false,
      stopped = false,
      reported = [],
    }: {
      text?: string;
      resumed?: boolean;
      stopped?: boolean;
      reported?: RemoteRunParams['collectedUsage'];
    }) {
      const controller = new AbortController();
      const step = createStep({}, controller);
      const services = createServices();
      const spendTokens = jest.mocked(deps.db.spendTokens);
      spendTokens.mockClear();
      let handlers: RemoteRunParams['handlers'];
      const run = await createRemoteRun(
        {
          ...step,
          messages: resumed ? [] : [new HumanMessage('Hi')],
          handlers: {},
          collectedUsage: reported,
          settlement: createRemoteUsageSettlement(step, services, deps, reported, {
            getBalanceConfig,
            getSafeErrorMetadata,
            recordCollectedUsage: jest.fn(async () => undefined),
            getTransactionsConfig,
            recordFallbackTokenUsage,
          }),
          processRun: async () => {
            const emit = (event: string, data: object) =>
              handlers?.[event].handle(event, data as never);
            /** The approved call runs again on resume, without a step that announces it. */
            if (resumed) {
              const tool_call = { ...call, output: 'Nothing found', progress: 1 };
              emit('on_run_step_completed', {
                result: { id: '', index: 0, type: 'tool_call', tool_call },
              });
            }
            if (text) {
              emit('on_run_step', {
                id: 'text',
                index: 0,
                stepDetails: { type: 'message_creation', message_creation: { message_id: 'm' } },
              });
              emit('on_message_delta', {
                id: 'text',
                delta: { content: [{ type: 'text', text }] },
              });
            }
            if (stopped) {
              controller.abort();
              throw new Error('aborted');
            }
            return undefined;
          },
        },
        services,
        {
          createRun: async (params) => {
            handlers = params.customHandlers;
            return {} as RemoteRun['run'];
          },
          createSafeUser,
          getSafeErrorMetadata,
          resolveRecursionLimit,
          createSubagentUsageSink,
          createCachedTokenCounter: async () => () => 7,
        },
      );
      await run.execute().catch(() => undefined);
      await Promise.all(step.tracked);
      return spendTokens.mock.calls.map(([metadata, tokens]) => ({
        context: metadata.context,
        ...tokens,
      }));
    }

    it.each([
      ['completed or paused', false, 'message'],
      ['stopped', true, 'abort'],
    ])('charges a %s run once for its prompt and answer', async (_name, stopped, context) => {
      expect(await charge({ text: 'The answer', stopped })).toEqual([
        { context, promptTokens: 7, completionTokens: count({ type: 'text', text: 'The answer' }) },
      ]);
    });

    it.each([
      ['completed', false, 'message'],
      ['stopped', true, 'abort'],
    ])('charges a resumed and %s run for its new text only', async (_name, stopped, context) => {
      expect(await charge({ text: 'After the pause', resumed: true, stopped })).toEqual([
        {
          context,
          promptTokens: undefined,
          completionTokens: count({ type: 'text', text: 'After the pause' }),
        },
      ]);
    });

    it.each([false, true])(
      'charges a resumed run that wrote nothing no tokens',
      async (stopped) => {
        expect(await charge({ resumed: true, stopped })).toEqual([]);
      },
    );

    it.each([false, true])(
      'leaves a run with reported usage alone (resumed: %s)',
      async (resumed) => {
        expect(await charge({ text: 'The answer', resumed, reported: usage })).toEqual([]);
      },
    );
  });

  it('keeps the caller and the grant of the run whatever its protocol adds', async () => {
    const { createRun } = await startRun(createStep(), async () => undefined, jest.fn(), {
      clientToolNames: new Set(['look_up']),
      granted: false,
      tenantId: 'tenant-2',
      user: { id: 'user-2' },
    });

    expect(createRun).toHaveBeenCalledWith(
      expect.objectContaining({
        clientToolNames: new Set(['look_up']),
        granted: true,
        tenantId: 'tenant-1',
        user: { id: 'user-1', role: 'USER' },
      }),
    );
  });

  it.each([
    ['gpt-4', 'o200k_base'],
    ['anthropic.Claude-sonnet', 'claude'],
  ])('counts the messages of %s as %s', async (model, encoding) => {
    const tokenCounter = jest.fn(() => 1);
    const createRun = jest.fn(async () => ({}) as RemoteRun['run']);
    const createCounter = jest.fn(async () => tokenCounter);
    const step = createStep();
    Object.assign(step.setup.primaryConfig, { model_parameters: { model } });
    const services = createServices();
    const tokenCountCache = { maxEntries: 3 };
    Object.assign(services.appConfig?.endpoints?.agents ?? {}, { tokenCountCache });

    await createRemoteRun(
      { ...step, messages: [], handlers: {}, collectedUsage: usage, settlement: settling() },
      services,
      {
        createRun,
        createSafeUser,
        getSafeErrorMetadata,
        resolveRecursionLimit,
        createSubagentUsageSink,
        createCachedTokenCounter: createCounter,
      },
    );

    expect(createCounter).toHaveBeenCalledWith(encoding, tokenCountCache);
    expect(createRun).toHaveBeenCalledWith(expect.objectContaining({ tokenCounter }));
  });

  it('shortens a long history that comes without token counts', async () => {
    const sent: unknown[][] = [];
    const server = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (part: Buffer) => parts.push(part));
      req.on('end', () => {
        sent.push(JSON.parse(Buffer.concat(parts).toString()).messages);
        const delta = { role: 'assistant', content: 'Done.' };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            model: 'gpt-4.1-mini',
            choices: [{ index: 0, delta, finish_reason: 'stop' }],
          })}\n\n`,
        );
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const step = createStep();
      const config = {
        ...step.setup.primaryConfig,
        provider: 'openAI',
        tools: [],
        maxContextTokens: 4000,
        model_parameters: {
          model: 'gpt-4.1-mini',
          apiKey: 'test-key',
          streaming: true,
          maxRetries: 0,
          configuration: { baseURL: `http://127.0.0.1:${port}/v1` },
        },
      };
      Object.assign(step.setup, { primaryConfig: config, runAgents: [config] });
      const messages = Array.from({ length: 40 }, (_, turn) => {
        const text = `Turn ${turn}. ${'A few plain words. '.repeat(100)}`;
        return turn % 2 ? new AIMessage(text) : new HumanMessage(text);
      });

      const run = await createRemoteRun(
        {
          ...step,
          messages: [...messages, new HumanMessage('And now?')],
          handlers: {},
          collectedUsage: [],
          settlement: settling(),
        },
        createServices(),
      );
      await run.execute();

      /** One call summarizes the old turns, the next one answers. */
      expect(sent).toHaveLength(2);
      for (const request of sent) expect(request.length).toBeLessThan(15);
      expect(sent[1].slice(-1)).toEqual([expect.objectContaining({ content: 'And now?' })]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  describe('answers to questions of earlier turns', () => {
    const asked = (output: string, runStepStatus: string) => ({
      content: [
        {
          type: 'tool_call',
          tool_call: {
            id: 'call',
            name: 'ask_user_question',
            args: '{"question":"Which colour?"}',
            output,
            runStepStatus,
          },
        },
      ],
    });
    const answered = asked('{"answer":"Blue"}', 'completed');
    const start = async (params: Partial<RemoteRunParams>, services = createServices()) => {
      const graph: { messages: BaseMessage[]; indexTokenCountMap?: object } = { messages: [] };
      const processRun = jest.fn(async () => undefined);
      const run = await createRemoteRun(
        {
          ...createStep({}),
          messages: [new HumanMessage('Paint it')],
          handlers: {},
          collectedUsage: [],
          settlement: settling(),
          processRun,
          ...params,
        },
        services,
        {
          createRun: async ({ messages = [], indexTokenCountMap }) => {
            Object.assign(graph, { messages, indexTokenCountMap });
            return {} as RemoteRun['run'];
          },
          createSafeUser,
          getSafeErrorMetadata,
          resolveRecursionLimit,
          createSubagentUsageSink,
          createCachedTokenCounter: async () => () => 7,
        },
      );
      await run.execute();
      expect(processRun).toHaveBeenCalledWith(
        expect.anything(),
        { messages: graph.messages },
        expect.anything(),
        expect.anything(),
      );
      return graph;
    };
    const texts = (messages: BaseMessage[]) => messages.map(({ content }) => content);

    it('go to the model before the new message, with a count of their own', async () => {
      const summary = new AIMessage('Until now');
      const messages = [summary, new HumanMessage('Paint it')];
      const graph = await start({ history: [answered], messages, indexTokenCountMap: { 0: 3 } });

      expect(texts(graph.messages)).toEqual([
        'Until now',
        expect.stringContaining('Q: Which colour?\nA: {"answer":"Blue"}'),
        'Paint it',
      ]);
      expect(graph).toMatchObject({ indexTokenCountMap: { 0: 3, 2: 7 } });
      expect(texts(messages)).toEqual(['Until now', 'Paint it']);
    });

    it('go to the model as the turn context worded them', async () => {
      const graph = await start({ answers: 'Q: Which colour?\nA: Blue' });
      expect(texts(graph.messages)).toEqual(['Q: Which colour?\nA: Blue', 'Paint it']);
    });

    it('do not go again to a run that goes on after an approval', async () => {
      const graph = await start({ history: [answered], messages: [] });
      expect(graph.messages).toEqual([]);
    });

    it('leave out the error of a question that was never asked', async () => {
      const failed = asked('Error: Expected string\n Please fix your mistakes.', 'failed');
      const graph = await start({ history: [failed] });
      expect(texts(graph.messages)).toEqual(['Paint it']);
    });

    it('stay out where an admin switched them off', async () => {
      const services = createServices();
      const agents = { askUserQuestion: { retainedAnswers: { enabled: false } } };
      Object.assign(services, { appConfig: { endpoints: { agents } } });
      const graph = await start({ history: [answered] }, services);
      expect(texts(graph.messages)).toEqual(['Paint it']);
    });
  });

  it('hands out the newest summary, and the signatures Gemini gave', async () => {
    const forwarded = jest.fn();
    let handlers: RemoteRunParams['handlers'];
    const emit = (event: string, data: object) => handlers?.[event].handle(event, data as never);
    const native = [{ text: 'Hi', thoughtSignature: 'signature' }];
    const part = (text: string) => ({ type: 'summary', content: [{ type: 'text', text }] });
    const run = await createRemoteRun(
      {
        ...createStep({}),
        messages: [new HumanMessage('Hi')],
        handlers: { on_summarize_complete: { handle: forwarded } },
        collectedUsage: [],
        settlement: settling(),
        processRun: async () => {
          emit('on_summarize_complete', { id: 's1', summary: part('First') });
          expect(run.readSummary()).toEqual({ part: part('First') });
          const output = new AIMessage('Hi');
          emit('on_chat_model_end', { output });
          expect(run.readSignatures()).toBeUndefined();
          captureGeminiReplayParts(output, native);
          emit('on_chat_model_end', { output });
          const call = { id: 'call', name: 'search', args: '{}' };
          emit('on_run_step', {
            id: 'tool',
            index: 0,
            stepDetails: { type: 'tool_calls', tool_calls: [call] },
          });
          emit('on_summarize_complete', { id: 's2', summary: part('Second') });
          emit('on_summarize_complete', { id: 's3', error: 'The model failed' });
          emit('on_summarize_complete', { id: 's4', summary: { type: 'summary' } });
          return undefined;
        },
      },
      createServices(),
      {
        createRun: async (params) => {
          handlers = params.customHandlers;
          return {} as RemoteRun['run'];
        },
        createSafeUser,
        getSafeErrorMetadata,
        resolveRecursionLimit,
        createSubagentUsageSink,
        createCachedTokenCounter: async () => () => 7,
      },
    );
    expect(run.readSummary()).toBeUndefined();
    await run.execute();
    expect(run.readSummary()).toEqual({ part: part('Second'), afterCallId: 'call' });
    const signed = { type: 'text', length: 2, thoughtSignature: 'signature' };
    expect(run.readSignatures()).toEqual({ turns: [[expect.objectContaining(signed)]] });
    expect(forwarded).toHaveBeenCalledTimes(4);
  });

  it('hands out the context and the cost, with those of its subagents, if it has a meter', async () => {
    const meter = createUsageMeter({ enabled: false });
    const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };
    const start = async (metered?: ReturnType<typeof createUsageMeter>) => {
      let params: Parameters<typeof createRun>[0] | undefined;
      const run = await createRemoteRun(
        {
          ...createStep({}),
          messages: [new HumanMessage('Hi')],
          handlers: {},
          collectedUsage: [],
          settlement: settling(),
          meter: metered,
          processRun: async () => {
            const event = 'on_context_usage';
            const shown = { runId: 'run', breakdown: { messageTokens: 7 }, contextBudget: 100 };
            params?.customHandlers?.[event]?.handle(event, shown as never);
            metered?.add(usage, { runId: 'run' });
            await params?.subagentUsageSink?.({ usage, subagentAgentId: 'child' } as never);
            return undefined;
          },
        },
        createServices(),
        {
          createRun: async (input) => {
            params = input;
            return {} as RemoteRun['run'];
          },
          createSafeUser,
          getSafeErrorMetadata,
          resolveRecursionLimit,
          createSubagentUsageSink,
          createCachedTokenCounter: async () => () => 7,
        },
      );
      await run.execute();
      return { run, params };
    };
    const { run } = await start(meter);
    expect(run.readUsage()).toEqual({
      usage: { input: 20, output: 10, cacheWrite: 0, cacheRead: 0 },
      contextUsage: expect.objectContaining({ runId: 'run', completedOutputTokens: 5 }),
    });
    const plain = await start();
    expect(plain.run.readUsage()).toBeUndefined();
    expect(plain.params?.customHandlers).not.toHaveProperty('on_context_usage');
  });

  it('rates only the first of two calls with the same id, whose result the answer keeps', async () => {
    let input: Parameters<typeof createRun>[0] | undefined;
    const rater = { rate: jest.fn(async () => undefined), finish: jest.fn() };
    const run = await createRemoteRun(
      {
        ...createStep(),
        rater,
        messages: [new HumanMessage('Look both up')],
        handlers: {},
        collectedUsage: [],
        settlement: settling(),
      },
      createServices(),
      {
        createRun: async (params) => {
          input = params;
          return { processStream: async () => undefined } as unknown as RemoteRun['run'];
        },
        createSafeUser,
        getSafeErrorMetadata,
        resolveRecursionLimit,
        createSubagentUsageSink,
        createCachedTokenCounter: async () => () => 1,
      },
    );
    await run.execute();
    const emit = (event: string, data: unknown) =>
      input?.customHandlers?.[event]?.handle(event, data as never);
    const call = { id: 'call_0', name: 'find', args: '{}' };
    const rated = { ...call, output: 'Found it' };
    ['first', 'second'].forEach((id, index) => {
      const stepDetails = { type: StepTypes.TOOL_CALLS, tool_calls: [call] };
      emit(GraphEvents.ON_RUN_STEP, { id, index, stepDetails });
      const result = { id, index, type: 'tool_call', tool_call: { ...rated, progress: 1 } };
      emit(GraphEvents.ON_RUN_STEP_COMPLETED, { result });
    });
    const show = jest.fn();
    await input?.rater?.rate({ ...rated, stepId: 'second' }, show);
    await input?.rater?.rate({ ...rated, stepId: 'first' }, show);
    expect(rater.rate.mock.calls).toEqual([[{ ...rated, stepId: 'first' }, show]]);

    emit(GraphEvents.ON_RUN_STEP_CLOSED, { id: 'second', status: 'completed', cause: 'failed' });
    expect(run.readCauses().size).toBe(0);
  });

  it('stamps failed ON_RUN_STEP_CLOSED status onto collected tool parts and updates preview tasks', async () => {
    let customHandlers: RemoteRunParams['handlers'] | undefined;
    const snapshots: Array<ReturnType<typeof answerTasks>> = [];
    const preview = {
      update: (parts: ReadonlyArray<MessageContentComplex | undefined>) => {
        snapshots.push(answerTasks(parts));
      },
      report: jest.fn(),
      close: jest.fn(),
    };
    const run = await createRemoteRun(
      {
        ...createStep(),
        messages: [new HumanMessage('Check logs')],
        handlers: {},
        collectedUsage: [],
        settlement: settling(),
        preview,
      },
      createServices(),
      {
        createRun: async (input) => {
          customHandlers = input.customHandlers;
          return { processStream: async () => undefined } as unknown as RemoteRun['run'];
        },
        createSafeUser,
        getSafeErrorMetadata,
        resolveRecursionLimit,
        createSubagentUsageSink,
        createCachedTokenCounter: async () => () => 1,
      },
    );
    await run.execute();
    customHandlers?.[GraphEvents.ON_RUN_STEP]?.handle(GraphEvents.ON_RUN_STEP, {
      id: 'step-tool-1',
      index: 0,
      stepDetails: {
        type: StepTypes.TOOL_CALLS,
        tool_calls: [
          { id: 'tc-1', name: 'query_logs', args: '{}' },
          { id: 'tc-2', name: 'fetch_metrics', args: '{}' },
        ],
      },
    } as never);
    expect(snapshots[snapshots.length - 1]).toEqual([
      { id: 'tc-1', name: 'query_logs', status: 'in_progress' },
      { id: 'tc-2', name: 'fetch_metrics', status: 'in_progress' },
    ]);
    customHandlers?.[GraphEvents.ON_RUN_STEP_COMPLETED]?.handle(GraphEvents.ON_RUN_STEP_COMPLETED, {
      result: {
        id: 'step-tool-1',
        index: 0,
        type: 'tool_call',
        tool_call: { id: 'tc-1', name: 'query_logs', args: '{}', output: 'ok', progress: 1 },
      },
    } as never);
    customHandlers?.[GraphEvents.ON_RUN_STEP_CLOSED]?.handle(GraphEvents.ON_RUN_STEP_CLOSED, {
      id: 'step-tool-1',
      status: 'failed',
      cause: 'empty',
    } as never);
    expect([...run.readCauses()]).toEqual([['tc-1', 'empty']]);
    customHandlers?.[StepEvents.ON_TOOL_RATING]?.handle(StepEvents.ON_TOOL_RATING, {
      id: 'step-other',
      rating: { verdict: 'no' },
    } as never);
    expect(run.readRatings().size).toBe(0);
    expect(snapshots[snapshots.length - 1]).toEqual([
      { id: 'tc-1', name: 'query_logs', status: 'complete' },
      { id: 'tc-2', name: 'fetch_metrics', status: 'error' },
    ]);
  });
});

describe('createRemoteUsageSettlement', () => {
  const settle = (
    recordCollectedUsage: jest.Mock,
    collected: RemoteRunParams['collectedUsage'] = [],
    fallback: typeof recordFallbackTokenUsage = recordFallbackTokenUsage,
    services: RemoteAgentServices = createServices(),
  ) =>
    createRemoteUsageSettlement(createStep(), services, deps, collected, {
      getBalanceConfig,
      getSafeErrorMetadata,
      recordCollectedUsage,
      getTransactionsConfig,
      recordFallbackTokenUsage: fallback,
    });
  const estimate = jest.fn(() => ({ promptTokens: 40, completionTokens: 4 }));

  async function withLedger(
    check: (
      db: RemoteAgentDeps['db'],
      transactions: ReturnType<typeof createModels>['Transaction'],
    ) => Promise<void>,
  ) {
    const mongo = await MongoMemoryServer.create();
    try {
      await mongoose.connect(mongo.getUri());
      const { Transaction } = createModels(mongoose);
      const methods = createMethods(mongoose);
      const db: RemoteAgentDeps['db'] = {
        ...methods,
        saveMessage: async (...args) => {
          const saved = await methods.saveMessage(...args);
          return saved
            ? { conversationId: saved.conversationId, messageId: saved.messageId }
            : null;
        },
      };
      await check(db, Transaction);
    } finally {
      await mongoose.disconnect();
      await mongo.stop();
    }
  }

  it('stores the executor only when API run collection is enabled', async () => {
    await withLedger(async (db, Transaction) => {
      for (const usageStats of [false, true]) {
        const step = createStep();
        const userId = new mongoose.Types.ObjectId().toString();
        step.principal = { ...step.principal, userId };
        const services = createServices();
        if (!services.appConfig) throw new Error('Missing test config');
        services.appConfig.interfaceConfig = { usageStats };
        const settlement = createRemoteUsageSettlement(step, services, { db }, [
          { ...usage[0], agentId: 'agent_remote' },
        ]);
        await settlement.settle('completed');
        const rows = await Transaction.find({ user: userId, messageId: step.runId }).lean();
        expect(rows.map((row) => row.tokenType).sort()).toEqual(['completion', 'prompt']);
        for (const row of rows) {
          if (usageStats) expect(row.agentId).toBe('agent_remote');
          else expect(row).not.toHaveProperty('agentId');
        }
      }
    });
  }, 60_000);

  it('attributes estimated API answers to a single saved agent', async () => {
    await withLedger(async (db, Transaction) => {
      for (const [usageStats, id, team, expected] of [
        [false, 'agent_remote', false, undefined],
        [undefined, 'agent_remote', false, undefined],
        [true, 'temporary-model', false, undefined],
        [true, 'agent_remote', true, undefined],
        [true, 'agent_remote____1', false, 'agent_remote'],
      ] as const) {
        const step = createStep();
        const userId = new mongoose.Types.ObjectId().toString();
        step.principal = { ...step.principal, userId };
        const primary = { ...step.setup.primaryConfig, id };
        step.setup.primaryConfig = primary;
        step.setup.runAgents = team ? [primary, { ...primary, id: 'agent_other' }] : [primary];
        const services = createServices();
        if (!services.appConfig) throw new Error('Missing test config');
        services.appConfig.interfaceConfig = { usageStats };
        const fresh = createRemoteUsageSettlement(step, services, { db }, []);
        await fresh.settle('completed', () => ({ promptTokens: 10, completionTokens: 5 }));
        const resumed = createRemoteUsageSettlement(step, services, { db }, []);
        await resumed.settle('stopped', () => ({ completionTokens: 3 }));
        const rows = await Transaction.find({ user: userId })
          .sort({ context: 1, tokenType: 1 })
          .lean();
        expect(rows).toMatchObject([
          { context: 'abort', tokenType: 'completion', rawAmount: -3 },
          { context: 'message', tokenType: 'completion', rawAmount: -5 },
          { context: 'message', tokenType: 'prompt', rawAmount: -10 },
        ]);
        for (const row of rows) {
          if (expected) expect(row.agentId).toBe(expected);
          else expect(row).not.toHaveProperty('agentId');
        }
      }
    });
  }, 60_000);

  beforeEach(() => {
    estimate.mockClear();
    jest.mocked(deps.db.spendTokens).mockClear();
  });

  it.each([
    ['completed', 'message'],
    ['failed', 'message'],
    ['stopped', 'abort'],
  ] as const)('charges a %s run once for what was reported', async (outcome, context) => {
    const record = jest.fn(async () => undefined);
    await settle(record, usage).settle(outcome, estimate);

    expect(estimate).not.toHaveBeenCalled();
    expect(deps.db.spendTokens).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ spendTokens: deps.db.spendTokens }),
      expect.objectContaining({
        user: 'user-1',
        messageId: 'run-1',
        conversationId: 'conversation-1',
        collectedUsage: usage,
        model: 'gpt-4',
        context,
      }),
    );
  });

  it.each([
    ['stopped', 1, 'abort'],
    ['failed', 0, 'message'],
    ['completed', 1, 'message'],
  ] as const)('estimates a %s run without a report %i times', async (outcome, times, context) => {
    await settle(jest.fn(async () => undefined)).settle(outcome, estimate);

    expect(deps.db.spendTokens).toHaveBeenCalledTimes(times);
    if (!times) return;
    expect(deps.db.spendTokens).toHaveBeenCalledWith(
      expect.objectContaining({ context, messageId: 'run-1', user: 'user-1' }),
      { promptTokens: 40, completionTokens: 4 },
    );
  });

  it('charges nothing for a remote A2A agent, stopped or not, whatever was reported', async () => {
    const card = 'https://agent.example/card.json';
    const services = createServices();
    const step = createStep();
    Object.assign(services.appConfig?.endpoints?.agents ?? {}, {
      sdkRuntimes: { travel: { a2a: { card }, roles: ['ADMIN'] } },
    });
    step.agent.sdk_runtime = { id: 'travel', protocolVersion: 1 };
    const record = jest.fn(async () => undefined);
    for (const collected of [[], usage]) {
      const { settle: end, sink } = createRemoteUsageSettlement(step, services, deps, collected, {
        getBalanceConfig,
        getSafeErrorMetadata,
        getTransactionsConfig,
        recordCollectedUsage: record,
        recordFallbackTokenUsage,
      });
      await sink(jest.fn())({});
      await end('stopped', estimate);
      await end('completed', estimate);
    }
    delete step.agent.sdk_runtime;
    expect(record).not.toHaveBeenCalled();
    expect(deps.db.spendTokens).not.toHaveBeenCalled();
  });

  it('charges nothing for a run stopped before it began', async () => {
    await settle(jest.fn(async () => undefined)).settle('stopped', undefined);
    expect(deps.db.spendTokens).not.toHaveBeenCalled();
  });

  it('does not fail an answered run when its usage cannot be recorded', async () => {
    const failing = jest.fn(async () => Promise.reject(new Error('database down')));
    await expect(settle(failing, usage).settle('completed')).resolves.toBeUndefined();
  });

  it('charges a call when it ends, taken from what the run holds, and only the rest at a stop', async () => {
    const record = jest.fn<Promise<undefined>, unknown[]>(async () => undefined);
    const collected: RemoteRunParams['collectedUsage'] = [];
    const turn = {};
    const hold = { id: 'hold-1', amount: 100 };
    updateChatTurnState(turn, { hold });
    const services = Object.assign(createServices(), { turn });
    const { handlers, settle: end } = settle(record, collected, undefined, services);
    const { on_chat_model_end } = handlers<NonNullable<RemoteRunParams['handlers']>>({
      on_chat_model_end: { handle: () => void collected.push(usage[0]) },
    });
    await on_chat_model_end.handle('on_chat_model_end', {});
    expect(record).toHaveBeenCalledTimes(1);
    collected.push({ input_tokens: 9, output_tokens: 1 });
    await end('stopped', estimate);
    expect(record.mock.calls).toEqual([
      [
        expect.anything(),
        expect.objectContaining({ collectedUsage: usage, context: 'message', hold }),
      ],
      [
        expect.anything(),
        expect.objectContaining({
          collectedUsage: [{ input_tokens: 9, output_tokens: 1 }],
          context: 'abort',
          hold,
        }),
      ],
    ]);
    expect(estimate).not.toHaveBeenCalled();
  });
});

describe('createRemoteToolOptions', () => {
  const keptCalls = {} as KeptCallFlows;
  const toolDeps = { getSkillToolDeps: () => ({}), getKeptCalls: () => keptCalls };

  /**
   * A channel message runs through this path with a key, and whether it may carry its user's
   * stored sign-in is checked from that key. Work that came back as a turn of its own would have
   * no key, so it would count as the user's automation and skip that check.
   */
  it('lets no work of a run come back later as a turn of its own', async () => {
    const executionContext = createRemoteExecutionContext({
      principal: { userId: 'user-1' },
      agentId: 'agent-1',
      protocol: 'responses',
      background: true,
    });
    const step = {
      ...createStep({ job: { streamId: 'run-1', jobCreatedAt: 7 } }),
      executionContext,
    };
    const options = createRemoteToolOptions(step, jest.fn(), createServices(), toolDeps);
    const wakeUps: Array<keyof typeof options> = [
      'backgroundToolCompletion',
      'eventActorDetachedAction',
      'subagentTasks',
    ];
    for (const wakeUp of wakeUps) expect(options).not.toHaveProperty(wakeUp);
    expect(captureTrigger(executionContext)).toBeUndefined();

    const { createRun } = await startRun(step, async () => undefined, jest.fn());
    expect(createRun).toHaveBeenCalledTimes(1);
    expect(createRun).toHaveBeenCalledWith(
      expect.not.objectContaining({ subagentTasks: expect.anything() }),
    );
  });

  it('loads the tools of the agent that called them, for the job of the run', async () => {
    const services = createServices();
    const child = {
      agent: { ...agent, id: 'agent-2', actions: ['api---example---com_action_act-2'] },
      actionsEnabled: true,
      toolRegistry: new Map([['search', { name: 'search' }]]),
    } as RemoteToolContext;
    const step = createStep({ job: { streamId: 'run-1', jobCreatedAt: 7 } });
    const getToolContext = jest.spyOn(step.setup, 'getToolContext').mockReturnValue(child);
    const signal = new AbortController().signal;
    const options = createRemoteToolOptions(step, jest.fn(), services, toolDeps);

    expect(options).toMatchObject({
      foregroundRunId: 'run-1',
      ordinaryToolCancellation: true,
      backgroundCompletionResultMaxChars: 9,
      agentResourceType: 'remoteAgent',
    });
    expect(options.keptCalls).toBe(keptCalls);
    await options.loadTools(['search'], 'agent-2', undefined, undefined, signal);

    expect(getToolContext).toHaveBeenCalledWith('agent-2', undefined);
    expect(services.loadTools).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: child.agent,
        actionsEnabled: true,
        agentResourceType: 'remoteAgent',
        toolNames: ['search'],
        unattended: true,
        signal,
        streamId: 'run-1',
        jobCreatedAt: 7,
      }),
    );
    expect(services.enrichTools).toHaveBeenCalledWith({
      result: { loadedTools: [] },
      ctx: child,
    });
  });

  describe('when the agents share files', () => {
    const context = { agent: { ...agent, id: 'agent-2' } } as RemoteToolContext;
    const child = { rootRunId: 'run-1' } as SubagentExecutionContext;
    const code = { codeSessionKey: 'shared' } as CodeExecutionContext;

    function share({ active = true, prepared = true } = {}) {
      const services = createServices();
      const step = createStep();
      const unshared = jest.spyOn(step.setup, 'getToolContext');
      const provision = jest.fn();
      const deliver = jest.fn();
      services.provisionFiles.mockReturnValue(provision);
      const runFiles = {
        session: { isActive: () => active },
        getContext: jest.fn(() => (prepared ? context : undefined)),
        getCodeExecutionContext: jest.fn(() => (active ? code : undefined)),
        wrapProvision: jest.fn(() => deliver),
        wrapToolEnd: jest.fn(() => deliver),
      };
      const report = jest.fn();
      const options = createRemoteToolOptions(
        { ...step, runFiles: runFiles as unknown as RemoteRunStep['runFiles'] },
        report,
        services,
        toolDeps,
      );
      const load = () =>
        options.loadTools(['search'], 'agent-2', undefined, undefined, undefined, child);
      return { options, services, runFiles, unshared, provision, deliver, report, load };
    }

    it('loads a subagent’s tools for the files and the code session it was given', async () => {
      const { options, services, runFiles, unshared, provision, deliver, report, load } = share();

      await load();

      expect(runFiles.getContext).toHaveBeenCalledWith('agent-2', child);
      expect(unshared).not.toHaveBeenCalled();
      expect(services.loadTools).toHaveBeenCalledWith(
        expect.objectContaining({ agent: context.agent, runFileCodeExecutionContext: code }),
      );
      expect(options.runFiles).toBe(runFiles.session);
      expect(runFiles.wrapProvision).toHaveBeenCalledWith(provision);
      expect(runFiles.wrapToolEnd).toHaveBeenCalledWith(report);
      expect(options).toMatchObject({ provisionFiles: deliver, toolEndCallback: deliver });
    });

    it('fails a subagent’s call whose files were not prepared, instead of using another agent’s', async () => {
      const { services, load } = share({ prepared: false });

      await expect(load()).rejects.toThrow('has not been prepared');
      expect(services.loadTools).not.toHaveBeenCalled();
    });

    it('loads tools as any other run while nothing is shared', async () => {
      const { unshared, runFiles, load } = share({ active: false });

      await load();

      expect(unshared).toHaveBeenCalledWith('agent-2', child);
      expect(runFiles.getContext).not.toHaveBeenCalled();
    });
  });
});
