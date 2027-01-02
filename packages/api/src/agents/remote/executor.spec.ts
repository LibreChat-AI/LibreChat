import { AIMessage } from '@librechat/agents/langchain/messages';
import { tenantStorage, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import type {
  RemoteAgentDeps,
  RemoteAgentHost,
  RemoteChatOutput,
  RemoteAgentServices,
  RemoteResponsesOutput,
} from './ports';
import type { ChatCompletionRunEnvelope, ResponsesRunEnvelope } from '../envelope';
import type { RemoteResponseHelpers } from './responses';
import type { RemoteChatHelpers } from './chat';
import type { RemoteRunParams } from './run';
import type { AgentRunScope } from './host';
import { createRemoteAgentExecutor } from './executor';
import * as api from '~/index';

type Caller = { id?: string; role?: string | null; tenantId?: string | null };

const isSubagentOwnerAdmissible = jest.fn(async () => true);
const deps = { db: { isSubagentOwnerAdmissible } } as unknown as RemoteAgentDeps;

function createEnvelope(
  principal: ChatCompletionRunEnvelope['principal'],
  payload: Partial<ChatCompletionRunEnvelope['payload']> = {},
): ChatCompletionRunEnvelope {
  return {
    version: 1,
    protocol: 'chat.completions',
    requestId: 'request-1',
    receivedAt: 1,
    principal,
    payload: { model: 'agent-1', messages: [{ role: 'user', content: 'Hi' }], ...payload },
  };
}

/** `tenantId` is the one the request was authenticated for. */
function createHost({ id, role, tenantId }: Caller, config: object = {}) {
  const services = {
    user: { id, role },
    tenantId,
    appConfig: config,
    openRecord: jest.fn(),
    balance: { admit: jest.fn(), takeDecision: jest.fn() },
  };
  const output = { error: jest.fn(), executionError: jest.fn(), connection: {} };
  return {
    services,
    output,
    host: {
      services: services as unknown as RemoteAgentServices,
      output: output as unknown as RemoteChatOutput,
    } satisfies RemoteAgentHost<RemoteChatOutput>,
  };
}

/** A run of the Responses API with the answer the worker's host gives: its runtime and one error. */
function createResponsesRun(
  { id, role, tenantId }: Caller,
  background: boolean,
  payload: Partial<ResponsesRunEnvelope['payload']> = {},
  config: object = {},
) {
  const { services } = createHost({ id, role, tenantId }, config);
  const release = jest.fn();
  const runtime = {
    responseId: 'resp_1',
    background,
    hooks: { release },
    connection: {},
    resolveContinuation: jest.fn(async () => ({
      conversationId: 'convo-1',
      parentMessageId: 'parent-1',
    })),
  };
  const output = {
    error: jest.fn(),
    executionError: jest.fn(),
    retire: jest.fn(async () => undefined),
    createRuntime: jest.fn(() => runtime),
  };
  const envelope: ResponsesRunEnvelope = {
    version: 1,
    protocol: 'responses',
    requestId: 'request-1',
    receivedAt: 1,
    principal,
    payload: { model: 'agent-1', input: 'Hi', ...payload },
  };
  return {
    runtime,
    output,
    services,
    envelope,
    host: {
      services: services as unknown as RemoteAgentServices,
      output: output as unknown as RemoteResponsesOutput,
    } satisfies RemoteAgentHost<RemoteResponsesOutput>,
  };
}

function createExecutor(overrides: Partial<RemoteChatHelpers & RemoteResponseHelpers> = {}) {
  const executeAgentRun = jest.fn(async () => undefined);
  const helpers = { ...api, executeAgentRun, ...overrides } as unknown as RemoteChatHelpers &
    RemoteResponseHelpers;
  return { executeAgentRun, executor: createRemoteAgentExecutor(deps, helpers) };
}

const principal = { userId: 'user-1', role: 'USER', tenantId: 'tenant-1' };
const caller = { id: 'user-1', role: 'USER', tenantId: 'tenant-1' };

describe('createRemoteAgentExecutor', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each<[string, Caller]>([
    ['another user', { ...caller, id: 'user-2' }],
    ['no user', { ...caller, id: undefined }],
    ['another role', { ...caller, role: 'ADMIN' }],
    ['no role', { ...caller, role: undefined }],
    ['another tenant', { ...caller, tenantId: 'tenant-2' }],
    ['no tenant', { ...caller, tenantId: undefined }],
  ])('refuses a host of %s before the run does anything', async (_name, other) => {
    const { executor, executeAgentRun } = createExecutor();
    const { host, services, output } = createHost(other);

    await expect(executor.chat(createEnvelope(principal), host)).rejects.toThrow(
      'must be executed by a host of the caller it is for',
    );

    expect(executeAgentRun).not.toHaveBeenCalled();
    expect(services.openRecord).not.toHaveBeenCalled();
    expect(output.error).not.toHaveBeenCalled();
  });

  it.each<[string, ChatCompletionRunEnvelope['principal'], Caller]>([
    ['neither role nor tenant', { userId: 'user-1' }, { id: 'user-1' }],
    ['both recorded as null', { userId: 'user-1' }, { id: 'user-1', role: null, tenantId: null }],
  ])(
    'accepts a caller with %s, and refuses an envelope that claims one',
    async (_name, plain, bare) => {
      const { executor, executeAgentRun } = createExecutor();

      await executor.chat(createEnvelope(plain), createHost(bare).host);
      expect(executeAgentRun).toHaveBeenCalledTimes(1);

      await expect(
        executor.chat(createEnvelope({ ...plain, role: 'ADMIN' }), createHost(bare).host),
      ).rejects.toThrow('must be executed by a host');
      await expect(
        executor.chat(createEnvelope({ ...plain, tenantId: 'tenant-1' }), createHost(bare).host),
      ).rejects.toThrow('must be executed by a host');
      expect(executeAgentRun).toHaveBeenCalledTimes(1);
    },
  );

  it.each<[string, object | undefined]>([
    ['nothing entered before', undefined],
    ['the scope of its own request', { userId: 'user-1', tenantId: 'tenant-1', keyId: 'key-1' }],
  ])('runs both protocols in its caller’s scope, with %s', async (_name, entered) => {
    const seen: unknown[] = [];
    const { executor } = createExecutor({
      executeAgentRun: (async () => {
        seen.push(tenantStorage.getStore());
      }) as never,
    });
    const run = async () => {
      await executor.chat(createEnvelope(principal), createHost(caller).host);
      const { envelope, host } = createResponsesRun(caller, false);
      await executor.responses(envelope, host);
    };

    await (entered ? tenantStorage.run(entered, run) : run());

    const scope = { requestId: 'request-1', ...entered, userId: 'user-1', tenantId: 'tenant-1' };
    expect(seen).toEqual([scope, scope]);
  });

  it.each([
    ['another tenant', { tenantId: 'tenant-2' }],
    ['another user', { tenantId: 'tenant-1', userId: 'user-2' }],
    ['the whole system', { tenantId: SYSTEM_TENANT_ID }],
  ])('refuses to run inside the scope of %s', async (_name, entered) => {
    const { executor, executeAgentRun } = createExecutor();

    await expect(
      tenantStorage.run(entered, () =>
        executor.chat(createEnvelope(principal), createHost(caller).host),
      ),
    ).rejects.toThrow('must be executed in the scope of the caller');
    expect(executeAgentRun).not.toHaveBeenCalled();
  });

  it.each([SYSTEM_TENANT_ID, '_'])('refuses the internal tenant %s', async (tenantId) => {
    const { executor, executeAgentRun } = createExecutor();

    await expect(
      executor.chat(
        createEnvelope({ ...principal, tenantId }),
        createHost({ ...caller, tenantId }).host,
      ),
    ).rejects.toThrow('must be executed in the scope of the caller');
    expect(executeAgentRun).not.toHaveBeenCalled();
  });

  it('settles only once the run has settled, and rejects when its settlement failed', async () => {
    let settle = (_error: Error): void => undefined;
    const { executor } = createExecutor({
      executeAgentRun: () =>
        new Promise((_resolve, reject) => {
          settle = reject;
        }),
    });
    const done = jest.fn();
    const run = executor.chat(createEnvelope(principal), createHost(caller).host);
    const observed = run.catch(done);
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).not.toHaveBeenCalled();

    settle(new Error('settlement failed'));
    await observed;
    expect(done).toHaveBeenCalledWith(new Error('settlement failed'));
  });

  it('enrolls a run with the fence that refuses the conversations of a deleted owner', async () => {
    const { executor, executeAgentRun } = createExecutor();
    const { host, services, output } = createHost(caller);

    await executor.chat(createEnvelope(principal, { conversation_id: 'convo-1' }), host);

    expect(executeAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'convo-1',
        connection: output.connection,
        balance: services.balance,
        isPrincipalActive: isSubagentOwnerAdmissible,
      }),
    );
    expect(services.openRecord).toHaveBeenCalledWith(
      expect.objectContaining({ entry: 'chat_completions', background: false }),
    );
  });

  it.each([
    ['filters', { filters: { messages: { pii: { starterPatterns: ['sk_prefix'] } } } }],
    ['messageFilter', { messageFilter: { pii: { starterPatterns: ['sk_prefix'] } } }],
  ])('refuses filtered content under %s before the run is enrolled', async (name, config) => {
    const { executor, executeAgentRun } = createExecutor();
    const { host, services, output } = createHost(caller, config);
    const messages = [{ role: 'user' as const, content: `sk-${'a1'.repeat(24)}` }];

    await executor.chat(createEnvelope(principal, { messages }), host);

    expect(output.error).toHaveBeenCalledWith(
      400,
      expect.any(String),
      'invalid_request_error',
      name === 'filters' ? 'content_filter_block' : 'message_filter_pii_block',
    );
    expect(services.openRecord).not.toHaveBeenCalled();
    expect(executeAgentRun).not.toHaveBeenCalled();
  });

  it('answers an unknown agent itself and prepares nothing for it', async () => {
    const setUpRemoteAgentRun = jest.fn();
    const admitBalance = jest.fn();
    const { executor } = createExecutor({
      setUpRemoteAgentRun,
      admitRemoteAgentRun: async () => ({ ok: false, error: { code: 'agent_not_found' } }),
      executeAgentRun: async ({ execute }) =>
        execute({ signal: new AbortController().signal } as Parameters<typeof execute>[0], {
          admitBalance,
        } satisfies AgentRunScope),
    });
    const { host, output } = createHost(caller);

    await executor.chat(createEnvelope(principal), host);

    expect(output.error).toHaveBeenCalledWith(
      404,
      'Agent not found: agent-1',
      'invalid_request_error',
      'model_not_found',
    );
    expect(setUpRemoteAgentRun).not.toHaveBeenCalled();
    expect(admitBalance).not.toHaveBeenCalled();
  });

  describe.each([
    ['in the foreground', false],
    ['as a background worker', true],
  ])('a Responses run %s', (_name, background) => {
    it.each<[string, Caller]>([
      ['another user', { ...caller, id: 'user-2' }],
      ['another role', { ...caller, role: 'ADMIN' }],
      ['another tenant', { ...caller, tenantId: 'tenant-2' }],
    ])('is refused for a host of %s before it does anything', async (_other, other) => {
      const { executor, executeAgentRun } = createExecutor();
      const { envelope, host, output, services } = createResponsesRun(other, background);

      await expect(executor.responses(envelope, host)).rejects.toThrow(
        'must be executed by a host',
      );

      expect(output.retire).toHaveBeenCalledTimes(1);
      expect(output.createRuntime).not.toHaveBeenCalled();
      expect(services.openRecord).not.toHaveBeenCalled();
      expect(executeAgentRun).not.toHaveBeenCalled();
    });

    it('ends its stored response when the scope it runs in is another caller’s', async () => {
      const { executor, executeAgentRun } = createExecutor();
      const { envelope, host, output } = createResponsesRun(caller, background);

      await expect(
        tenantStorage.run({ tenantId: 'tenant-2' }, () => executor.responses(envelope, host)),
      ).rejects.toThrow('must be executed in the scope of the caller');

      expect(output.retire).toHaveBeenCalledTimes(1);
      expect(output.createRuntime).not.toHaveBeenCalled();
      expect(executeAgentRun).not.toHaveBeenCalled();
    });

    it('stays refused when its stored response cannot be ended', async () => {
      const { executor, executeAgentRun } = createExecutor();
      const { envelope, host, output } = createResponsesRun(
        { ...caller, id: 'user-2' },
        background,
      );
      output.retire.mockRejectedValueOnce(new Error('storage down'));

      await expect(executor.responses(envelope, host)).rejects.toThrow(
        'must be executed by a host',
      );
      expect(executeAgentRun).not.toHaveBeenCalled();
    });

    it('is enrolled with the owner fence and its record, and releases its runtime', async () => {
      const executeAgentRun = jest.fn(async ({ release }) => release?.());
      const { executor } = createExecutor({ executeAgentRun: executeAgentRun as never });
      const { envelope, host, runtime, services } = createResponsesRun(caller, background);

      await executor.responses(envelope, host);

      expect(executeAgentRun).toHaveBeenCalledWith(
        expect.objectContaining({
          envelope,
          runId: 'resp_1',
          conversationId: 'convo-1',
          captureTerminalOutcome: true,
          balance: services.balance,
          connection: runtime.connection,
          isPrincipalActive: isSubagentOwnerAdmissible,
        }),
      );
      expect(runtime.hooks.release).toHaveBeenCalledTimes(1);
      expect(services.openRecord).toHaveBeenCalledWith({
        runId: 'resp_1',
        agentId: 'agent-1',
        entry: 'responses',
        background,
      });
    });

    it('refuses filtered content before a runtime or a record exists', async () => {
      const { executor, executeAgentRun } = createExecutor();
      const { envelope, host, output, services } = createResponsesRun(
        caller,
        background,
        { input: `sk-${'a1'.repeat(24)}` },
        { filters: { messages: { pii: { starterPatterns: ['sk_prefix'] } } } },
      );

      await executor.responses(envelope, host);

      expect(output.error).toHaveBeenCalledWith(
        400,
        expect.any(String),
        'invalid_request',
        'content_filter_block',
      );
      expect(output.createRuntime).not.toHaveBeenCalled();
      expect(services.openRecord).not.toHaveBeenCalled();
      expect(executeAgentRun).not.toHaveBeenCalled();
    });
  });

  it('gives the graph the options of its runtime, its SDK files and the history it continues', async () => {
    const edited = `sk-${'a1'.repeat(24)}`;
    const rows = [
      {
        messageId: 'question',
        parentMessageId: null,
        isCreatedByUser: true,
        text: 'Hi',
        files: [{ file_id: 'kept' }, { file_id: 'gone' }],
      },
      {
        messageId: 'answer',
        parentMessageId: 'question',
        isCreatedByUser: false,
        content: [{ type: 'text', text: edited }],
        userSubmittedPaths: ['/content/0/text'],
        contextMeta: { calibrationRatio: 1.2, encoding: 'claude' },
      },
    ];
    Object.assign(deps, {
      db: {
        isSubagentOwnerAdmissible,
        getMessages: async () => rows,
        getOwnedFileContents: async () => [
          { file_id: 'kept', filename: 'kept.csv', type: 'text/csv', llmDeliveryPath: 'none' },
        ],
      },
      getOwnerText: () => undefined,
      getUsageKey: () => undefined,
      getMCPManager: () => ({}),
    });
    const createRemoteRun = jest.fn<never, [RemoteRunParams]>(() => {
      throw new Error('stopped before the model');
    });
    const primaryConfig = { id: 'agent-1', provider: 'openAI', model: 'gpt-4' };
    const { executor } = createExecutor({
      createRemoteRun,
      assertModelBoundContent: () => undefined,
      createToolExecuteHandler: () => ({ handle: jest.fn() }),
      createRemoteToolOptions: jest.fn(),
      createRemoteUsageSettlement: jest.fn(),
      applyContextToAgent: async () => undefined,
      admitRemoteAgentRun: async () =>
        ({
          ok: true,
          value: { agent: primaryConfig, codeEnvironmentDecision: {}, runtime: {} },
        }) as never,
      setUpRemoteAgentRun: async () =>
        ({
          primaryConfig,
          memories: { read: async () => ({ contents: [] }) },
          runAgents: [primaryConfig],
          modelBoundAgents: [primaryConfig],
          agentToolContexts: new Map(),
          handoffAgentConfigs: new Map(),
        }) as never,
      executeAgentRun: ({ execute, release }) =>
        execute(
          { signal: new AbortController().signal, createdAt: 7 } as Parameters<typeof execute>[0],
          {
            admitBalance: async () => undefined,
          } satisfies AgentRunScope,
        ).finally(release),
    });
    const { envelope, host, runtime } = createResponsesRun(
      caller,
      true,
      { previous_response_id: 'answer' },
      { filters: { messages: { pii: { starterPatterns: ['sk_prefix'] } } } },
    );
    const pausedContextMeta = { calibrationRatio: 1.4, encoding: 'claude' };
    const resumed = { processRun: jest.fn(), graphOptions: { sessionStartSource: 'resume' } };
    const seedAggregator = jest.fn();
    const keepAuthoredSkills = jest.fn();
    const holdFiles = jest.fn();
    const primeSkills = jest.fn(async () => ({ initialSessions: skillSessions }));
    const sdkFiles = { session: { bind: jest.fn(), close: jest.fn() }, selectFiles: jest.fn() };
    const runFiles = { session: {}, getContext: jest.fn() };
    const runFileTurn = {
      getOwnedFiles: jest.fn(),
      selectFiles: jest.fn(),
      bind: jest.fn(() => runFiles),
      close: jest.fn(),
    };
    const emitAttachment = jest.fn();
    const files = jest.fn((host: object) => ({ ...host, req: {} }));
    const skillSessions = new Map([['code', { session_id: 'skills' }]]);
    const answerPreview = jest.fn();
    Object.assign(runtime, {
      answerPreview,
      seedAggregator,
      processRun: resumed.processRun,
      graphOptions: async () => resumed.graphOptions,
      graphMessages: () => [],
      pausedSkills: () => ['called'],
      pausedContextMeta: () => pausedContextMeta,
      keepAuthoredSkills,
      holdFiles,
      inputChain: (chain: object) => chain,
      toolContext: () => ({ streamId: 'resp_1' }),
    });
    Object.assign(host.services, {
      buildScopedContext: async () => new Map(),
      primeSkills,
      prewarmCode: () => undefined,
      resolveParameters: async () => undefined,
      getConfigServers: async () => undefined,
      applyContext: async () => undefined,
      openMemories: () => ({
        load: async () => undefined,
        read: async () => ({ contents: [] }),
        rights: async () => ({ allowed: false, reader: 'key' }),
      }),
      openTurnContext: async () => undefined,
      checkMCPLoad: () => undefined,
      openSdkFiles: () => sdkFiles,
      openRunFiles: () => runFileTurn,
      files,
    });
    Object.assign(host.output, {
      toolEnd: jest.fn(),
      attachments: () => emitAttachment,
      summarization: () => ({}),
    });

    await expect(executor.responses(envelope, host)).rejects.toThrow('stopped before the model');

    expect(seedAggregator).toHaveBeenCalledWith(expect.objectContaining({ textChunks: [] }));
    expect(primeSkills).toHaveBeenCalledWith(expect.objectContaining({ skillNames: ['called'] }));
    expect(holdFiles).toHaveBeenCalledWith(['kept'], expect.any(Function));
    expect(keepAuthoredSkills).toHaveBeenCalledWith(
      expect.objectContaining({ handle: expect.anything() }),
    );
    // The preview reads handoff names for the person who asked: the run gives it none it loaded.
    const [[, ...loadedNames]] = answerPreview.mock.calls;
    expect(loadedNames).toEqual([]);
    const [params] = createRemoteRun.mock.calls[0];
    expect(params.processRun).toBe(resumed.processRun);
    expect(params.contextMeta).toBe(pausedContextMeta);
    expect(params.initialSessions).toBe(skillSessions);
    expect(params.sdkFiles).toBe(sdkFiles.session);
    expect(files).toHaveBeenCalledWith(
      expect.objectContaining({
        selectSdkFiles: sdkFiles.selectFiles,
        selectRunFiles: runFileTurn.selectFiles,
        getOwnedFiles: runFileTurn.getOwnedFiles,
      }),
    );
    expect(sdkFiles.session.close).toHaveBeenCalledTimes(1);
    expect(params.runFiles).toBe(runFiles);
    expect(runFileTurn.bind).toHaveBeenCalledWith(
      expect.objectContaining({ createdAt: 7, emitAttachment }),
    );
    expect(runFileTurn.close).toHaveBeenCalledTimes(1);
    expect(params.options).toMatchObject(resumed.graphOptions);
    expect(params.messages).toEqual([]);
    const inspect = (sourceMessageId: string) => {
      const message = new AIMessage({ content: edited, additional_kwargs: { sourceMessageId } });
      for (const callback of params.modelCallbacks ?? []) {
        if ('handleChatModelStart' in callback) {
          callback.handleChatModelStart(undefined, [[message]] as never, 'run-1');
        }
      }
    };
    expect(() => inspect('answer')).toThrow('Submitted content');
    expect(() => inspect('a-message-of-this-run')).not.toThrow();
  });
});
