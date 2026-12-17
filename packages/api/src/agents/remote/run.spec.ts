import { createServer } from 'http';
import { AIMessage, HumanMessage } from '@librechat/agents/langchain/messages';
import type { AddressInfo } from 'net';
import type { RemoteAgentDeps, RemoteAgentServices, RemoteToolContext } from './ports';
import type { RemoteRun, RemoteRunParams, RemoteRunStep, SettleUsage } from './run';
import type { RemoteRunSetup } from './setup';
import { createRemoteRun, createRemoteToolOptions, createRemoteUsageSettlement } from './run';
import { getBalanceConfig, getTransactionsConfig } from '~/app/config';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createCachedTokenCounter } from '../client';
import { createSubagentUsageSink } from '../usage';
import { resolveRecursionLimit } from '../config';
import { createSafeUser } from '~/utils/env';

const agent = { id: 'agent-1', provider: 'openAI' } as RemoteRunStep['agent'];
const usage = [{ input_tokens: 3, output_tokens: 2 }] as RemoteRunParams['collectedUsage'];
const deps = { db: { spendTokens: jest.fn() } } as unknown as RemoteAgentDeps;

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
      track: (write) => {
        tracked.push(write);
        return write;
      },
    },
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
  settleUsage: SettleUsage,
  options?: RemoteRunParams['options'],
) {
  const graph = { processStream: processRun } as unknown as RemoteRun['run'];
  const createRun = jest.fn(async () => graph);
  const services = createServices();
  const run = await createRemoteRun(
    { ...step, messages: [], handlers: {}, collectedUsage: usage, options, settleUsage },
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

    expect(settleUsage.mock.calls).toEqual([[outcome, usage]]);
    expect(step.tracked).toEqual([settled]);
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
      { ...step, messages: [], handlers: {}, collectedUsage: usage, settleUsage: jest.fn() },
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
          settleUsage: jest.fn(),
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
});

describe('createRemoteUsageSettlement', () => {
  const settle = (recordCollectedUsage: jest.Mock) =>
    createRemoteUsageSettlement(createStep(), createServices(), deps, {
      getBalanceConfig,
      getSafeErrorMetadata,
      recordCollectedUsage,
      getTransactionsConfig,
    });

  it('charges a completed run and nothing for one that failed or was stopped', async () => {
    const record = jest.fn(async () => undefined);
    const settleUsage = settle(record);

    expect(settleUsage('failed', usage)).toBeUndefined();
    expect(settleUsage('stopped', usage)).toBeUndefined();
    expect(record).not.toHaveBeenCalled();

    await settleUsage('completed', usage);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ spendTokens: deps.db.spendTokens }),
      expect.objectContaining({
        user: 'user-1',
        messageId: 'run-1',
        conversationId: 'conversation-1',
        collectedUsage: usage,
        model: 'gpt-4',
      }),
    );
  });

  it('does not fail an answered run when its usage cannot be recorded', async () => {
    const settleUsage = settle(jest.fn(async () => Promise.reject(new Error('database down'))));
    await expect(settleUsage('completed', usage)).resolves.toBeUndefined();
  });
});

describe('createRemoteToolOptions', () => {
  it('loads the tools of the agent that called them, for the job of the run', async () => {
    const services = createServices();
    const child = { agent: { ...agent, id: 'agent-2' }, actionsEnabled: true } as RemoteToolContext;
    const step = createStep({ job: { streamId: 'run-1', jobCreatedAt: 7 } });
    const getToolContext = jest.spyOn(step.setup, 'getToolContext').mockReturnValue(child);
    const signal = new AbortController().signal;
    const options = createRemoteToolOptions(step, jest.fn(), services, {
      getSkillToolDeps: () => ({}),
    });

    expect(options).toMatchObject({
      foregroundRunId: 'run-1',
      ordinaryToolCancellation: true,
      backgroundCompletionResultMaxChars: 9,
    });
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
});
