import { z } from 'zod';
import { Constants } from '@librechat/agents';
import { tool } from '@librechat/agents/langchain/tools';
import {
  AgentCapabilities,
  EToolResources,
  FileContext,
  FileSources,
  configSchema,
} from 'librechat-data-provider';
import type {
  CodeEnvFile,
  ToolExecuteResult,
  ToolExecuteBatchRequest,
  SubagentExecutionContext,
} from '@librechat/agents';
import type { Agent, AgentSubagentsConfig, CodeEnvRef, TFile } from 'librechat-data-provider';
import type { FileProvisionCommit } from '@librechat/data-schemas';
import type { ProvisionCallbackDeps } from '~/files/provision/callback';
import type { CodeExecutionContext } from '~/agents/execution';
import type { RunFileSessionDeps } from './session';
import type { RunFileToolContext } from './host';
import type { ServerRequest } from '~/types';
import { createRunFileHost, resolveRunFileCodeExecutionContext } from './host';
import { getProvisionedFileNotice } from '~/files/provision/callback';
import { createFileProvisionRecovery } from '../../files/operations';
import { allowSkillUse } from '~/skills/learning.helper';
import { createToolExecuteHandler } from '../handlers';
import { RagEmbeddingError } from '~/files/rag/errors';
import * as sessionModule from './session';

jest.mock('../prewarm', () => ({ markSandboxReady: jest.fn() }));

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));

function file(id: string, overrides: Partial<TFile> = {}): TFile {
  return {
    file_id: id,
    filename: `${id}.csv`,
    filepath: `/uploads/${id}.csv`,
    user: 'user',
    tenantId: 'tenant',
    type: 'text/csv',
    bytes: 12,
    embedded: false,
    object: 'file',
    usage: 0,
    source: FileSources.local,
    context: FileContext.message_attachment,
    llmDeliveryPath: 'none',
    metadata: { destinationChosen: false },
    ...overrides,
  };
}

function identity(id = 'child'): SubagentExecutionContext {
  return {
    rootRunId: 'run',
    hookSessionId: 'run',
    depth: 1,
    ancestry: [
      {
        subagentRunId: id,
        subagentType: 'worker',
        subagentKind: 'agent',
        subagentAgentId: 'worker',
        parentRunId: 'run',
        parentAgentId: 'parent',
        parentToolCallId: `spawn-${id}`,
      },
    ],
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function harness(
  options: {
    inputs?: TFile[];
    setup?: TFile[];
    capabilities?: string[];
    parentSubagents?: AgentSubagentsConfig;
    maxFiles?: number;
    hasEntityEmbeddings?: jest.Mock;
    adoptLegacySearchEmbeddings?: jest.Mock;
    checkSessionsAlive?: jest.Mock;
  } = {},
) {
  const input = options.inputs ?? [file('input')];
  const setup = options.setup ?? [file('worker-setup', { context: FileContext.agents })];
  const parsed = configSchema.parse({
    version: '1.3.9',
    endpoints: {
      agents: {
        capabilities: options.capabilities ?? [
          AgentCapabilities.context,
          AgentCapabilities.subagents,
        ],
        fileSharing: {
          enabled: true,
          ...(options.maxFiles != null && { maxFiles: options.maxFiles }),
        },
      },
    },
  });
  const req = {
    user: { id: 'user', tenantId: 'tenant', role: 'USER' },
    config: { endpoints: { agents: parsed.endpoints?.agents } },
  } as ServerRequest;
  const agent = (id: string): Agent =>
    ({
      id,
      name: id,
      provider: 'openAI',
      model: 'gpt-4o',
      tools: [Constants.EXECUTE_CODE, EToolResources.file_search, EToolResources.context],
      tool_resources:
        id === 'worker'
          ? {
              execute_code: { file_ids: setup.map((entry) => entry.file_id) },
              file_search: { file_ids: setup.map((entry) => entry.file_id) },
            }
          : undefined,
      subagents:
        id === 'parent' && options.parentSubagents != null
          ? options.parentSubagents
          : { enabled: true, shareFiles: true, allowSelf: false, agent_ids: ['worker'] },
    }) as Agent;
  const contexts = new Map<string, RunFileToolContext>(
    ['parent', 'worker'].map((id) => [
      id,
      {
        agent: agent(id),
        codeEnvAvailable: true,
        // Base initialization may contain historical runtime resources. Only persisted
        // setup membership and this run's manifest may reach an execution host.
        tool_resources: { execute_code: { files: [file('historical')] } },
        codeExecutionContext: {
          baseUrl: 'https://code.example',
          executionProfile: 'stateful',
          executionRouteKey: 'managed-worker',
          environmentType: 'managed',
          codeSessionKey: 'base-agent-session',
          runtimeSessionHint: 'base-agent-session',
          statefulSessions: true,
        },
      },
    ]),
  );
  const loadFiles = jest.fn(async (_ids: string[]) => structuredClone(setup));
  const filterFiles = jest.fn(async ({ files }: { files: TFile[] }) => files);
  const saved: TFile[] = [];
  const listPublications = jest.fn(async () => structuredClone(saved));
  const publish = jest.fn<
    ReturnType<RunFileSessionDeps['publish']>,
    Parameters<RunFileSessionDeps['publish']>
  >(async ({ scope, artifact, provenance }) => {
    const published = file(`published-${provenance.sourceFileId}`, {
      filename: artifact.name,
      conversationId: scope.conversationId,
      context: FileContext.run_artifact,
      metadata: { destinationChosen: false, runFile: provenance },
    });
    saved.push(published);
    return structuredClone(published);
  });
  type CodeProvision = ProvisionCallbackDeps['provisionToCodeEnv'];
  const codeResult = ({
    file: candidate,
    entity_id,
    sandboxFilename,
    route,
  }: Parameters<CodeProvision>[0]): Awaited<ReturnType<CodeProvision>> => {
    const routeKey = route?.executionRouteKey ?? route?.executionProfile ?? 'default';
    const ref: CodeEnvRef = {
      kind: entity_id ? 'agent' : 'user',
      id: entity_id ?? 'user',
      file_id: `remote-${candidate.file_id}`,
      storage_session_id: `storage-${entity_id ?? 'user'}`,
      executionProfile: route?.executionProfile ?? 'default',
      executionRouteKey: routeKey,
      sandboxFilename: sandboxFilename ?? candidate.filename,
    };
    return {
      referenceSet: { codeEnvRefs: { [routeKey]: ref } },
      refUpdate: { file_id: candidate.file_id, routeKey, ref },
      sandboxFilename: sandboxFilename ?? candidate.filename,
    };
  };
  const provisionToCodeEnv = jest.fn<ReturnType<CodeProvision>, Parameters<CodeProvision>>(
    async (params) => codeResult(params),
  );
  const provisionToVectorDB = jest.fn<
    ReturnType<ProvisionCallbackDeps['provisionToVectorDB']>,
    Parameters<ProvisionCallbackDeps['provisionToVectorDB']>
  >(async ({ file: candidate }) => ({
    embedded: true,
    fileUpdate: { file_id: candidate.file_id, embedded: true },
  }));
  const updateCodeEnvRef = jest.fn(
    async (_update: Parameters<ProvisionCallbackDeps['updateCodeEnvRef']>[0]): Promise<unknown> =>
      undefined,
  );
  const addEmbeddedEntity = jest.fn(
    async (_update: Parameters<ProvisionCallbackDeps['addEmbeddedEntity']>[0]): Promise<unknown> =>
      undefined,
  );
  const updateFile = jest.fn(
    async (_update: Parameters<ProvisionCallbackDeps['updateFile']>[0]): Promise<unknown> =>
      undefined,
  );
  const emit = jest.fn(async () => undefined);
  const encodeMessages = jest.fn(async () => []);
  const spy = jest.spyOn(sessionModule, 'createRunFileSession');
  const host = createRunFileHost({
    req,
    contexts,
    createdAt: Date.now(),
    inputFileIds: new Set(input.map((entry) => entry.file_id)),
    getInputs: () => [
      ...input,
      uploaded('foreign-history', { user: 'other', ref: { id: 'other' } }),
    ],
    loadFiles,
    filterFiles,
    listPublications,
    snapshots: {
      capture: jest.fn(async () => ({ snapshotId: 'private-output', size: 12, sha256: 'hash' })),
      discard: jest.fn(async () => undefined),
      close: jest.fn(async () => undefined),
    },
    publish,
    emit,
    validateMessages: jest.fn(),
    encodeMessages,
    provisioning: {
      fileStorage: {
        recovery: createFileProvisionRecovery(),
        acquireFileProvision: jest.fn(async () => true),
        releaseFileProvision: jest.fn(async () => true),
        commitFileProvision: jest.fn(
          async ({ claim, code, entityId, embedded }: FileProvisionCommit) => {
            let result: unknown;
            if (code) result = await updateCodeEnvRef({ file_id: claim.file_id, ...code });
            else if (entityId != null)
              result = await addEmbeddedEntity({ file_id: claim.file_id, entityId });
            else result = await updateFile({ file_id: claim.file_id, embedded });
            return result !== null && result !== false;
          },
        ),
      },
      provisionToCodeEnv,
      provisionToVectorDB,
      updateCodeEnvRef,
      updateFile,
      addEmbeddedEntity,
      hasEntityEmbeddings: options.hasEntityEmbeddings,
      adoptLegacySearchEmbeddings: options.adoptLegacySearchEmbeddings,
      checkSessionsAlive: options.checkSessionsAlive,
    },
  });
  const deps = spy.mock.calls[spy.mock.calls.length - 1][0];
  host.session.activate('run', 'conversation', ['parent']);
  const signal = new AbortController().signal;
  const prepare = (context = identity(), suppliedSignal = signal) =>
    host.session.prepare({
      executionContext: context,
      memberAgentIds: ['worker'],
      signal: suppliedSignal,
      resumed: false,
    });
  const publishOutput = async (context = identity(), id = 'output') => {
    await host.session.capture(
      'worker',
      context,
      `tool-${id}`,
      {
        session_id: `private-${context.ancestry[0].subagentRunId}`,
        files: [{ id, name: `${id}.csv` }],
      },
      host.getContext('worker', context)?.codeExecutionContext,
    );
    const artifact = (await host.session.list('worker', context)).artifacts.find(
      (entry) => entry.filename === `${id}.csv`,
    );
    if (!artifact) throw new Error('Expected staged artifact');
    return host.session.publish('worker', context, artifact.artifact_id, [], signal);
  };
  return {
    host,
    deps,
    req,
    contexts,
    input,
    setup,
    saved,
    signal,
    prepare,
    publishOutput,
    loadFiles,
    filterFiles,
    publish,
    emit,
    encodeMessages,
    listPublications,
    provisionToCodeEnv,
    provisionToVectorDB,
    updateCodeEnvRef,
    addEmbeddedEntity,
    codeResult,
  };
}

/** A file "Upload to Code Environment" stored: the sandbox reference exists before the run. */
function uploaded(
  id: string,
  { ref, ...overrides }: Partial<TFile> & { ref?: Partial<CodeEnvRef> } = {},
): TFile {
  const stored = {
    kind: 'user',
    id: 'user',
    file_id: `stored-${id}`,
    storage_session_id: `upload-${id}`,
    executionProfile: 'stateful',
    executionRouteKey: 'managed-worker',
    provisionedAt: Date.now(),
    ...ref,
  } as CodeEnvRef;
  return file(id, {
    llmDeliveryPath: undefined,
    metadata: {
      destinationChosen: true,
      codeEnvRef: stored,
      codeEnvRefs: { [stored.executionRouteKey ?? 'default']: stored },
    },
    ...overrides,
  });
}

/** The files the sandbox is given on the subagent's code call, as the Code API receives them. */
async function codeCall(
  h: ReturnType<typeof harness>,
  context = identity(),
): Promise<CodeEnvFile[] | undefined> {
  let injected: CodeEnvFile[] | undefined;
  const bash = tool(
    async (_input, config) => {
      injected = (config.toolCall as { _injected_files?: CodeEnvFile[] })._injected_files;
      return 'ok';
    },
    { name: 'bash_tool', description: 'Run a command', schema: z.object({ command: z.string() }) },
  );
  const handler = createToolExecuteHandler({
    runFiles: h.host.session,
    provisionFiles: (names, agentId, signal, executionContext) =>
      h.host.provisionPrepared(names, agentId!, signal!, executionContext),
    loadTools: async () => ({
      loadedTools: [bash],
      configurable: {
        codeExecutionContext: h.host.getContext('worker', context)?.codeExecutionContext,
      },
    }),
  });
  const [result] = await new Promise<ToolExecuteResult[]>((resolve, reject) => {
    void handler.handle('on_tool_execute', {
      agentId: 'worker',
      executionContext: context,
      toolCalls: [{ id: 'call', name: 'bash_tool', args: { command: 'ls /mnt/data' } }],
      signal: h.signal,
      resolve,
      reject,
    } as ToolExecuteBatchRequest & { executionContext: SubagentExecutionContext });
  });
  expect(result.status).toBe('success');
  return injected;
}

describe('run file execution host', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each(['unsupported', 'expired', 'timer', 'database', 'provisioning', 'unregistered child'])(
    'limits file preparation failures to the authorized scope (%s)',
    async (failure) => {
      if (failure === 'timer') jest.useFakeTimers();
      const clock = failure === 'expired' ? jest.spyOn(Date, 'now') : undefined;
      const h = harness({ inputs: [file('input', { bytes: 2_000_000 })], setup: [] });
      await h.prepare();
      if (failure === 'unsupported') {
        h.req.config!.fileConfig = { endpoints: { openAI: { totalSizeLimit: 1 } } };
      } else if (failure === 'expired') {
        const expired = Date.now() + h.req.config!.endpoints!.agents!.fileSharing!.ttlMs + 1;
        clock!.mockReturnValue(expired);
      } else if (failure === 'timer') {
        try {
          await jest.advanceTimersByTimeAsync(
            h.req.config!.endpoints!.agents!.fileSharing!.ttlMs + 1,
          );
        } finally {
          jest.useRealTimers();
        }
      } else if (failure === 'database') {
        h.listPublications.mockRejectedValueOnce(new Error('/private/db'));
      }
      const lookup = tool(async () => 'ok', {
        name: 'lookup',
        description: 'Look up',
        schema: z.object({}),
      });
      const handler = createToolExecuteHandler({
        runFiles: h.host.session,
        checkSkillUse: allowSkillUse,
        getSkillByName: async (name, [id]) => ({
          _id: id,
          name,
          body: 'Stored instructions',
          version: 1,
          fileCount: 0,
        }),
        provisionFiles: async () => {
          if (failure === 'provisioning') throw new Error('/private/storage');
        },
        loadTools: async () => {
          if (!h.host.getContext('worker', identity())) throw new Error('Missing execution');
          return {
            loadedTools: [lookup],
            configurable: { codeEnvAvailable: false, accessibleSkillIds: ['skill-id'] },
          };
        },
      });
      const results = await new Promise<ToolExecuteResult[]>((resolve, reject) => {
        void handler.handle('on_tool_execute', {
          agentId: 'worker',
          executionContext:
            failure === 'unregistered child'
              ? { ...identity(), rootRunId: 'other-run' }
              : identity(),
          signal: h.signal,
          toolCalls: [
            { id: 'code', name: Constants.EXECUTE_CODE, args: {} },
            { id: 'search', name: EToolResources.file_search, args: {} },
            { id: 'lookup', name: 'lookup', args: {} },
            { id: 'skill', name: 'read_file', args: { path: 'my-skill/SKILL.md' } },
          ],
          resolve,
          reject,
        } as ToolExecuteBatchRequest & { executionContext: SubagentExecutionContext });
      });
      if (failure === 'unregistered child') {
        expect(results.map((result) => result.status)).toEqual([
          'error',
          'error',
          'error',
          'error',
        ]);
        expect(results[2].errorMessage).toMatch(/agent could not be verified/);
        return;
      }
      expect(results.map((result) => result.status)).toEqual([
        'error',
        'error',
        'success',
        'success',
      ]);
      expect(results[3].content).toContain('Stored instructions');
      if (failure === 'expired' || failure === 'timer') {
        const { session } = h.host;
        expect(session.recordFiles?.('worker', identity(), [file('mcp-output')])).toEqual([]);
        const child = {
          executionContext: identity(),
          memberAgentIds: ['worker'],
          signal: h.signal,
          resumed: false,
        };
        const answer = { content: 'Done' };
        await expect(session.complete(child, answer)).resolves.toEqual(answer);
        await expect(session.list('parent')).rejects.toThrow('expired');
      }
      expect(results[0].errorMessage).toMatch(/files/i);
      expect(JSON.stringify(results)).not.toContain('/private');
    },
  );

  it.each([true, false])(
    'gives a subagent a file uploaded to the code environment, parent code execution=%s',
    async (parentCode) => {
      const h = harness({ inputs: [uploaded('data')], setup: [] });
      h.contexts.get('parent')!.codeEnvAvailable = parentCode;
      await h.prepare();

      expect(await codeCall(h)).toEqual([
        {
          id: 'stored-data',
          resource_id: 'user',
          storage_session_id: 'upload-data',
          name: 'data.csv',
          kind: 'user',
        },
      ]);
      expect(h.provisionToCodeEnv).not.toHaveBeenCalled();
    },
  );

  it('gives each of two subagents running at once its own copy of the reference', async () => {
    const h = harness({ inputs: [uploaded('data')], setup: [] });
    const runs = [identity('first'), identity('second')];
    await Promise.all(runs.map((run) => h.prepare(run)));

    const calls = await Promise.all(runs.map((run) => codeCall(h, run)));

    expect(calls.map((files) => files?.map((entry) => entry.id))).toEqual([
      ['stored-data'],
      ['stored-data'],
    ]);
    expect(h.provisionToCodeEnv).not.toHaveBeenCalled();
  });

  it('gives a nested subagent the file', async () => {
    const h = harness({ inputs: [uploaded('data')], setup: [] });
    h.contexts.get('worker')!.agent!.subagents = {
      enabled: true,
      shareFiles: true,
      allowSelf: false,
      agent_ids: ['worker'],
    };
    await h.prepare();
    const outer = identity();
    const nested: SubagentExecutionContext = {
      ...outer,
      depth: 2,
      ancestry: [
        ...outer.ancestry,
        {
          ...outer.ancestry[0],
          subagentRunId: 'nested',
          parentRunId: 'child',
          parentAgentId: 'worker',
          parentToolCallId: 'spawn-nested',
        },
      ],
    };
    await h.prepare(nested);

    expect((await codeCall(h, nested))?.map((entry) => entry.id)).toEqual(['stored-data']);
  });

  it('gives a subagent reconstructed after a pause the file', async () => {
    const h = harness({ inputs: [uploaded('data')], setup: [] });
    await h.host.session.prepare({
      executionContext: identity(),
      memberAgentIds: ['worker'],
      signal: h.signal,
      resumed: true,
    });

    expect((await codeCall(h))?.map((entry) => entry.id)).toEqual(['stored-data']);
  });

  it('uploads once to a subagent deployment that did not issue the reference', async () => {
    const elsewhere = uploaded('data', {
      ref: { executionProfile: 'default', executionRouteKey: 'default' },
    });
    const h = harness({ inputs: [elsewhere], setup: [] });
    await h.prepare();

    expect((await codeCall(h))?.map((entry) => entry.id)).toEqual(['remote-data']);
    expect(h.provisionToCodeEnv).toHaveBeenCalledTimes(1);
  });

  it('uploads an expired file again instead of handing over its old reference', async () => {
    const checkSessionsAlive = jest.fn(async () => new Set<string>());
    const h = harness({ inputs: [uploaded('data')], setup: [], checkSessionsAlive });
    await h.prepare();

    expect((await codeCall(h))?.map((entry) => entry.id)).toEqual(['remote-data']);
    expect(checkSessionsAlive).toHaveBeenCalledWith(
      expect.objectContaining({ routeKey: 'managed-worker', baseURL: 'https://code.example' }),
    );
  });

  it('hands over the subagent own setup file under the agent that owns it', async () => {
    const setup = uploaded('manual', {
      context: FileContext.agents,
      ref: { kind: 'agent', id: 'worker' },
    });
    const h = harness({ inputs: [], setup: [setup] });
    await h.prepare();

    expect(await codeCall(h)).toEqual([
      expect.objectContaining({ id: 'stored-manual', kind: 'agent', resource_id: 'worker' }),
    ]);
    expect(h.provisionToCodeEnv).not.toHaveBeenCalled();
  });

  it('never hands over a reference filed under another person or agent', async () => {
    const h = harness({
      inputs: [
        uploaded('theirs', { ref: { id: 'other' } }),
        uploaded('private', { ref: { kind: 'agent', id: 'parent' } }),
      ],
      setup: [],
    });
    await h.prepare();

    const files = await codeCall(h);

    expect(files?.map((entry) => entry.id).sort()).toEqual(['remote-private', 'remote-theirs']);
    expect(files?.map((entry) => entry.resource_id)).toEqual(['user', 'user']);
  });

  it.each([
    ['sharing is off for the parent', false],
    ['the only stored file is not one of this run', true],
  ])('gives a subagent no file when %s', async (_name, shareFiles) => {
    const h = harness({
      inputs: shareFiles ? [] : [uploaded('data')],
      setup: [],
      parentSubagents: { enabled: true, shareFiles, allowSelf: false, agent_ids: ['worker'] },
    });
    await h.prepare();

    expect(
      await h.host.provisionPrepared([Constants.EXECUTE_CODE], 'worker', h.signal, identity()),
    ).toEqual(shareFiles ? [] : undefined);
    expect(h.provisionToCodeEnv).not.toHaveBeenCalled();
  });

  it('keeps the newest of two uploaded files with one name and renames a queued third', async () => {
    const name = { filename: 'data.csv' };
    const h = harness({
      inputs: [
        uploaded('older', { ...name, updatedAt: new Date(1) }),
        uploaded('newer', { ...name, updatedAt: new Date(2) }),
        file('unrouted', name),
      ],
      setup: [],
    });
    await h.prepare();

    const files = await codeCall(h);

    expect(files?.map((entry) => entry.id)).toEqual(['stored-newer', 'remote-unrouted']);
    expect(files?.[0].name).toBe('data.csv');
    expect(files?.[1].name).not.toBe('data.csv');
  });

  it('still hands over a stored file when another one is too large to upload', async () => {
    const h = harness({ inputs: [uploaded('data'), file('huge')], setup: [] });
    h.provisionToCodeEnv.mockRejectedValue(
      Object.assign(new Error('413'), { isAxiosError: true, response: { status: 413 } }),
    );
    await h.prepare();

    expect((await codeCall(h))?.map((entry) => entry.id)).toEqual(['stored-data']);
  });

  it('does not lose the other files to a reference that names no session', async () => {
    const h = harness({
      inputs: [uploaded('broken', { ref: { storage_session_id: '' } }), uploaded('data')],
      setup: [],
    });
    await h.prepare();

    expect((await codeCall(h))?.map((entry) => entry.id)).toEqual(['stored-data']);
  });

  it.each([
    ['file_search', { file_search: { citations: ['document'] } }],
    ['web_search', { web_search: { results: ['page'] } }],
    ['set_memory', { memory: { key: 'preference', value: 'saved' } }],
    ['interactive_tool', { ui_resources: { data: ['widget'] } }],
    [
      'generate_image',
      { content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,aQ==' } }] },
    ],
  ])('preserves ordinary %s artifact delivery from a shared-file child', async (name, artifact) => {
    const h = harness();
    await h.prepare();
    const callback = jest.fn(async () => undefined);
    const data = { output: { name, tool_call_id: 'other-output', content: '', artifact } };
    const metadata = { executingAgentId: 'worker', executionContext: identity() };

    await h.host.deliverToolEnd(callback, data, metadata);

    expect(callback).toHaveBeenCalledWith(data, metadata);
    expect(h.deps.snapshots.capture).not.toHaveBeenCalled();
    expect((await h.host.session.list('worker', identity())).artifacts).toEqual([]);
  });

  it.each(['execute_code', 'bash_tool', 'create_file'])(
    'keeps %s outputs private until publication',
    async (name) => {
      const h = harness();
      await h.prepare();
      const callback = jest.fn(async () => undefined);
      await h.host.deliverToolEnd(
        callback,
        {
          output: {
            name,
            tool_call_id: 'private-output',
            content: '',
            artifact: {
              session_id: 'sandbox',
              files: [{ id: 'chart', name: 'chart.png' }],
            },
          },
        },
        { executingAgentId: 'worker', executionContext: identity() },
      );

      expect(callback).not.toHaveBeenCalled();
      expect(h.emit).not.toHaveBeenCalled();
      expect((await h.host.session.list('worker', identity())).artifacts).toEqual([
        { artifact_id: expect.any(String), filename: 'chart.png' },
      ]);
      const [artifact] = (await h.host.session.list('worker', identity())).artifacts;
      await h.host.session.publish('worker', identity(), artifact.artifact_id, [], h.signal);
      expect(h.emit).toHaveBeenCalledTimes(1);
    },
  );

  it('does not publish a private sandbox image merely because the child reads it', async () => {
    const h = harness();
    await h.prepare();
    const callback = jest.fn(async () => undefined);
    const artifact = {
      content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,aQ==' } }],
    };
    const data = {
      output: { name: 'read_file', tool_call_id: 'inspect-image', content: 'Image', artifact },
    };

    await h.host.deliverToolEnd(callback, data, {
      executingAgentId: 'worker',
      executionContext: identity(),
    });

    expect(callback).not.toHaveBeenCalled();
    expect(h.emit).not.toHaveBeenCalled();
    expect(h.deps.snapshots.capture).not.toHaveBeenCalled();
    expect(data.output.artifact).toBe(artifact);
  });

  it('reuses the handler authorized batch without a second publication query', async () => {
    const h = harness();
    await expect(
      h.host.provisionPrepared([Constants.EXECUTE_CODE], 'parent', h.signal),
    ).rejects.toThrow('not been prepared');
    await h.prepare();
    await h.host.session.prepareTools('worker', identity(), h.signal);
    const reads = h.listPublications.mock.calls.length;
    await h.host.provisionPrepared([Constants.EXECUTE_CODE], 'worker', h.signal, identity());
    expect(h.listPublications).toHaveBeenCalledTimes(reads);
    expect(h.provisionToCodeEnv).toHaveBeenCalledTimes(2);
  });

  it('keeps current inputs user-scoped and each agent setup agent-scoped without historical files', async () => {
    const current = file('current', { context: FileContext.agents });
    const h = harness({ inputs: [current] });
    h.loadFiles.mockResolvedValue([...h.setup, file('unrequested-setup', { user: 'other' })]);
    await h.prepare();
    await h.host.provision([Constants.EXECUTE_CODE, 'file_search'], 'worker', h.signal, identity());
    expect(h.loadFiles).toHaveBeenCalledWith(['worker-setup']);
    expect(h.filterFiles).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'worker', userId: 'user' }),
    );
    const codeCalls = h.provisionToCodeEnv.mock.calls.map(([params]) => [
      params.file.file_id,
      params.entity_id,
    ]);
    expect(codeCalls).toEqual(
      expect.arrayContaining([
        ['current', undefined],
        ['worker-setup', 'worker'],
      ]),
    );
    expect(codeCalls).toHaveLength(2);
    expect(
      h.provisionToVectorDB.mock.calls.map(([params]) => [params.file.file_id, params.entity_id]),
    ).toEqual(
      expect.arrayContaining([
        ['current', undefined],
        ['worker-setup', 'worker'],
      ]),
    );
    const context = h.host.getContext('worker', identity());
    expect(
      context?.tool_resources?.execute_code?.files?.map((entry) => entry.file_id).sort(),
    ).toEqual(['current', 'worker-setup']);
    expect(context?.tool_resources?.file_search?.file_ids).toEqual(['worker-setup']);
    expect(context?.provisionState?.agentScopedFileIds).toEqual(new Set(['worker-setup']));
    expect(current.metadata?.codeEnvRefs).toBeUndefined();
    expect(
      h.contexts.get('worker')?.tool_resources?.execute_code?.files?.map((entry) => entry.file_id),
    ).toEqual(['historical']);
  });

  it.each([false, true])(
    'confirms an unrecorded setup embedding instead of embedding it again, graph-only=%s',
    async (graphOnly) => {
      /* A worker's File Search setup file embedded before namespaces were tracked already has
       * vectors in the worker's namespace; a shared-file run must not store a second copy. */
      const hasEntityEmbeddings = jest.fn().mockResolvedValue(true);
      const adoptLegacySearchEmbeddings = jest.fn().mockResolvedValue(['worker-setup']);
      const h = harness({
        setup: [file('worker-setup', { context: FileContext.agents, embedded: true })],
        hasEntityEmbeddings,
        adoptLegacySearchEmbeddings,
        ...(graphOnly && {
          capabilities: [AgentCapabilities.context, AgentCapabilities.subagent_graphs],
          parentSubagents: {
            enabled: false,
            graphsEnabled: true,
            shareFiles: true,
            allowSelf: false,
            graphs: [
              {
                type: 'team',
                name: 'Team',
                description: 'Work',
                agent_ids: ['worker'],
                edges: [],
                entry_agent_id: 'worker',
                result_agent_id: 'worker',
              },
            ],
          },
        }),
      });
      await h.prepare();
      await h.host.provision(['file_search'], 'worker', h.signal, identity());

      expect(hasEntityEmbeddings).toHaveBeenCalledWith(
        expect.objectContaining({ file_id: 'worker-setup', entity_id: 'worker' }),
      );
      expect(h.provisionToVectorDB.mock.calls.map(([params]) => params.file.file_id)).not.toContain(
        'worker-setup',
      );
    },
  );

  it('retains only admitted advertised paths when preparing isolated child queues', async () => {
    const current = file('input', { filename: 'data.csv' });
    const h = harness({ inputs: [current] });
    const source = h.contexts.get('worker')!;
    source.provisionState = {
      codeEnvFiles: [current],
      vectorDBFiles: [],
      aliveFileIds: new Set(),
      agentScopedFileIds: new Set(['worker-setup']),
      codeEnvDestinations: new Map([
        ['input', 'data-shared.csv'],
        ['worker-setup', 'setup-advertised.csv'],
        ['historical', 'private-history.csv'],
      ]),
    };
    const executions = [identity('first'), identity('second')];
    await Promise.all(executions.map((execution) => h.prepare(execution)));
    for (const execution of executions) {
      const destinations = h.host.getContext('worker', execution)?.provisionState
        ?.codeEnvDestinations;
      expect(destinations).toEqual(
        new Map([
          ['input', 'data-shared.csv'],
          ['worker-setup', 'setup-advertised.csv'],
        ]),
      );
      expect(destinations).not.toBe(source.provisionState.codeEnvDestinations);
      await h.host.provision([Constants.EXECUTE_CODE], 'worker', h.signal, execution);
    }
    expect(h.provisionToCodeEnv).toHaveBeenCalledTimes(4);
    for (const [params] of h.provisionToCodeEnv.mock.calls) {
      expect(params.sandboxFilename).toBe(
        source.provisionState.codeEnvDestinations?.get(params.file.file_id),
      );
    }
    expect(source.provisionState.codeEnvDestinations?.has('historical')).toBe(true);
    expect(
      h.host.getContext('worker', executions[0])?.provisionState?.codeEnvDestinations,
    ).not.toBe(h.host.getContext('worker', executions[1])?.provisionState?.codeEnvDestinations);
  });

  it('keeps an image the shared agent generated out of an isolated child queue', async () => {
    /* The child receives only what the manifest grants. An image queued on the agent's
     * shared context belongs to the execution that generated it. */
    const h = harness();
    const generated = file('generated-image', {
      filename: 'generated-image.png',
      type: 'image/png',
      context: FileContext.image_generation,
      llmDeliveryPath: undefined,
      metadata: undefined,
    });
    h.contexts.get('worker')!.generatedFiles = [Promise.resolve(generated)];
    await h.prepare();

    expect(h.host.getContext('worker', identity())?.generatedFiles).toBeUndefined();
    await h.host.provision([Constants.EXECUTE_CODE], 'worker', h.signal, identity());
    expect(h.provisionToCodeEnv.mock.calls.map(([params]) => params.file.file_id)).not.toContain(
      'generated-image',
    );
  });

  it('isolates concurrent executions of the same agent without broadening storage grants', async () => {
    const h = harness();
    const first = identity('first');
    const second = identity('second');
    const results = await Promise.all([h.prepare(first), h.prepare(second)]);
    const a = h.host.getContext('worker', first)!;
    const b = h.host.getContext('worker', second)!;
    expect(a).not.toBe(b);
    expect(a.provisionState?.codeEnvFiles[0]).not.toBe(b.provisionState?.codeEnvFiles[0]);
    expect(a.codeExecutionContext?.codeSessionKey).not.toBe(b.codeExecutionContext?.codeSessionKey);
    expect(a.codeExecutionContext?.runtimeSessionHint).toBe(a.codeExecutionContext?.codeSessionKey);
    expect(b.codeExecutionContext?.runtimeSessionHint).toBe(b.codeExecutionContext?.codeSessionKey);
    expect(results[0].agentSessions?.worker.codeSessionKey).toBe(
      a.codeExecutionContext?.codeSessionKey,
    );
    expect(results[1].agentSessions?.worker.codeSessionKey).toBe(
      b.codeExecutionContext?.codeSessionKey,
    );
    await Promise.all(
      [first, second].map((context) =>
        h.host.provision([Constants.EXECUTE_CODE], 'worker', h.signal, context),
      ),
    );
    expect(h.provisionToCodeEnv.mock.calls.map(([params]) => params.entity_id)).toEqual(
      expect.arrayContaining([undefined, 'worker']),
    );
    expect(
      h.provisionToCodeEnv.mock.calls.every(
        ([params]) => params.entity_id == null || params.entity_id === 'worker',
      ),
    ).toBe(true);
    expect(h.contexts.get('worker')?.codeExecutionContext?.codeSessionKey).toBe(
      'base-agent-session',
    );
  });

  it('keeps a refused setup file out of a subagent search after publication', async () => {
    const h = harness();
    await h.prepare();
    const embed = h.provisionToVectorDB.getMockImplementation()!;
    h.provisionToVectorDB.mockImplementation(async (params) => {
      if (params.file.file_id === 'worker-setup') {
        throw new RagEmbeddingError('RAG_EMBEDDING_REFUSED', { fileRefused: true });
      }
      return embed(params);
    });
    await h.host.provision(['file_search'], 'worker', h.signal, identity());
    await h.publishOutput();
    h.provisionToVectorDB.mockImplementation(embed);

    const files = await h.host.provision(['file_search'], 'worker', h.signal, identity());
    expect(getProvisionedFileNotice(files, 'file_search')).toContain('"worker-setup.csv"');
    expect(
      h.host.getContext('worker', identity())?.tool_resources?.file_search?.file_ids,
    ).not.toContain('worker-setup');
  });

  it('refreshes after publication while retaining successful resources, context and setup hydration', async () => {
    const h = harness();
    await h.prepare();
    await h.host.provision([Constants.EXECUTE_CODE, 'file_search'], 'worker', h.signal, identity());
    const before = h.host.getContext('worker', identity());
    const published = await h.publishOutput();
    await h.host.provision([Constants.EXECUTE_CODE, 'file_search'], 'worker', h.signal, identity());
    expect(h.host.getContext('worker', identity())).toBe(before);
    expect(
      before?.tool_resources?.execute_code?.files?.map((entry) => entry.file_id).sort(),
    ).toEqual(['input', published.file_id, 'worker-setup'].sort());
    expect(h.provisionToCodeEnv).toHaveBeenCalledTimes(3);
    expect(h.provisionToVectorDB).toHaveBeenCalledTimes(3);
    expect(h.loadFiles).toHaveBeenCalledTimes(1);
    expect(h.emit).toHaveBeenCalledTimes(1);
    expect(h.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        artifact: expect.objectContaining({ sessionId: 'private-child' }),
        provenance: expect.objectContaining({
          agentId: 'worker',
          executionId: 'child',
          parentExecutionId: 'run',
        }),
      }),
    );
  });

  it('does not provision private staged outputs before explicit publication', async () => {
    const h = harness({ setup: [] });
    await h.prepare();
    await h.host.session.capture('worker', identity(), 'private-call', {
      session_id: 'private-child',
      files: [{ id: 'private-file', name: 'private.csv' }],
    });
    await h.host.provision([Constants.EXECUTE_CODE], 'worker', h.signal, identity());
    expect(h.provisionToCodeEnv.mock.calls.map(([params]) => params.file.file_id)).toEqual([
      'input',
    ]);
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.emit).not.toHaveBeenCalled();
  });

  it('preserves the root historical resources and runtime while descendants receive current inputs', async () => {
    const h = harness();
    const root = h.contexts.get('parent')!;
    root.tool_resources!.file_search = { file_ids: ['parent-setup'] };
    root.provisionState = {
      codeEnvFiles: [file('historical-deferred')],
      vectorDBFiles: [],
      aliveFileIds: new Set(),
      agentScopedFileIds: new Set(['parent-setup']),
    };
    const originalCodeContext = root.codeExecutionContext;
    await h.prepare();
    await h.host.provision([Constants.EXECUTE_CODE], 'parent', h.signal);
    const published = await h.publishOutput();
    await h.host.provision([Constants.EXECUTE_CODE], 'parent', h.signal);
    expect(h.host.getContext('parent')).toBe(root);
    expect(root.codeExecutionContext).toBe(originalCodeContext);
    expect(root.codeExecutionContext?.codeSessionKey).toBe('base-agent-session');
    expect(root.tool_resources?.file_search?.file_ids).toEqual(['parent-setup']);
    expect(root.tool_resources?.execute_code?.files?.map((entry) => entry.file_id).sort()).toEqual(
      ['historical', 'historical-deferred', 'input', published.file_id].sort(),
    );
    expect(
      h.host
        .getContext('worker', identity())
        ?.provisionState?.codeEnvFiles.map((entry) => entry.file_id)
        .sort(),
    ).toEqual(['input', 'worker-setup']);
    expect(
      h.provisionToCodeEnv.mock.calls.filter(
        ([params]) => params.file.file_id === 'historical-deferred',
      ),
    ).toHaveLength(1);
    expect(h.loadFiles).toHaveBeenCalledTimes(1);
  });

  it('keeps successful refs across a partial failure, publication refresh and retry', async () => {
    const h = harness({ inputs: [file('good'), file('retry')], setup: [] });
    let fail = true;
    h.provisionToCodeEnv.mockImplementation(async (params) => {
      if (params.file.file_id === 'retry' && fail) throw new Error('Temporary Code API outage');
      return h.codeResult(params);
    });
    await h.prepare();
    await expect(
      h.host.provision([Constants.EXECUTE_CODE], 'worker', h.signal, identity()),
    ).rejects.toThrow('Failed to provision');
    const before = h.host.getContext('worker', identity());
    expect(before?.pendingProvisionedCodeFiles?.map((entry) => entry.id)).toEqual(['remote-good']);
    const published = await h.publishOutput();
    fail = false;
    const recovered = await h.host.provision(
      [Constants.EXECUTE_CODE],
      'worker',
      h.signal,
      identity(),
    );
    expect(h.host.getContext('worker', identity())).toBe(before);
    expect(recovered?.map((entry) => entry.id).sort()).toEqual(
      ['remote-good', 'remote-retry', `remote-${published.file_id}`].sort(),
    );
    expect(
      h.provisionToCodeEnv.mock.calls.filter(([params]) => params.file.file_id === 'good'),
    ).toHaveLength(1);
    expect(before?.provisionState?.codeEnvFiles).toEqual([]);
  });

  it('rejects an older snapshot arriving after a newer grant removal', async () => {
    const h = harness({ setup: [] });
    await h.prepare();
    const published = await h.publishOutput();
    const context = h.host.getContext('worker', identity());
    const actor = h.host.session.actorFor('worker', identity());
    const sessionKey = context!.codeExecutionContext!.codeSessionKey;
    await h.deps.prepareAgent({
      actor,
      files: [...h.input, published],
      sessionKey,
      revision: 5,
      signal: h.signal,
    });
    await h.deps.prepareAgent({ actor, files: h.input, sessionKey, revision: 6, signal: h.signal });
    await h.deps.prepareAgent({
      actor,
      files: [...h.input, published],
      sessionKey,
      revision: 4,
      signal: h.signal,
    });
    expect(h.host.getContext('worker', identity())).toBe(context);
    expect(context?.provisionState?.codeEnvFiles.map((entry) => entry.file_id)).toEqual(['input']);
  });

  it('joins an in-flight refresh before a later snapshot can retain a deleted publication', async () => {
    const h = harness({ setup: [] });
    const read = deferred<TFile[]>();
    try {
      await h.prepare();
      const published = await h.publishOutput();
      await h.host.session.prepareTools('worker', identity(), h.signal);
      const context = h.host.getContext('worker', identity());
      expect(context?.provisionState?.codeEnvFiles.map((entry) => entry.file_id)).toContain(
        published.file_id,
      );
      h.saved.splice(0);
      h.listPublications.mockImplementationOnce(() => read.promise);
      const reads = h.listPublications.mock.calls.length;
      const refreshed = h.host.session.prepareTools('worker', identity(), h.signal);
      let snapshotSettled = false;
      const snapshot = h.host.session
        .prepareTools('worker', identity(), h.signal, 'snapshot')
        .then(() => {
          snapshotSettled = true;
        });
      await new Promise<void>((resolve) => setImmediate(resolve));
      const settledBeforeRead = snapshotSettled;
      read.resolve([]);
      await Promise.all([refreshed, snapshot]);

      const provisioned = await h.host.provisionPrepared(
        [Constants.EXECUTE_CODE],
        'worker',
        h.signal,
        identity(),
      );
      expect(settledBeforeRead).toBe(false);
      expect(h.listPublications).toHaveBeenCalledTimes(reads + 1);
      expect(h.host.getContext('worker', identity())).toBe(context);
      expect(provisioned?.map((entry) => entry.id)).toEqual(['remote-input']);
      expect(context?.tool_resources?.execute_code?.files?.map((entry) => entry.file_id)).toEqual([
        'input',
      ]);
    } finally {
      read.resolve([]);
      await h.host.session.close();
    }
  });

  it('serializes preparation with provisioning without blocking another execution', async () => {
    const h = harness({ setup: [] });
    const first = identity('first');
    const second = identity('second');
    const same = identity('same');
    await Promise.all([h.prepare(first), h.prepare(second), h.prepare(same)]);
    const secondContext = h.host.getContext('worker', second)!;
    await h.deps.prepareAgent({
      actor: h.host.session.actorFor('worker', second),
      files: [file('independent')],
      sessionKey: secondContext.codeExecutionContext!.codeSessionKey,
      revision: 100,
      signal: h.signal,
    });
    const entered = deferred<void>();
    const finish = deferred<void>();
    h.provisionToCodeEnv.mockImplementationOnce(async (params) => {
      entered.resolve();
      await finish.promise;
      return h.codeResult(params);
    });
    const upload = h.host.provision([Constants.EXECUTE_CODE], 'worker', h.signal, first);
    await entered.promise;
    const before = h.host.getContext('worker', first)!;
    let refreshed = false;
    const refresh = h.deps
      .prepareAgent({
        actor: h.host.session.actorFor('worker', first),
        files: [...h.input, file('new')],
        sessionKey: before.codeExecutionContext!.codeSessionKey,
        revision: 100,
        signal: h.signal,
      })
      .then(() => {
        refreshed = true;
      });
    let sharedSettled = false;
    const shared = h.host
      .provisionPrepared([Constants.EXECUTE_CODE], 'worker', h.signal, same)
      .then((result) => {
        sharedSettled = true;
        return result;
      });
    try {
      const independent = await h.host.provisionPrepared(
        [Constants.EXECUTE_CODE],
        'worker',
        h.signal,
        second,
      );
      expect(independent?.map((entry) => entry.id)).toEqual(['remote-independent']);
      expect(refreshed).toBe(false);
      expect(sharedSettled).toBe(false);
    } finally {
      finish.resolve();
      await Promise.all([upload, refresh, shared]);
    }
    expect((await shared)?.map((entry) => entry.id)).toEqual(['remote-input']);
    expect(
      h.provisionToCodeEnv.mock.calls.filter(([params]) => params.file.file_id === 'input'),
    ).toHaveLength(1);
    expect(h.host.getContext('worker', first)).toBe(before);
    expect(before.tool_resources?.execute_code?.files?.map((entry) => entry.file_id)).toEqual([
      'input',
    ]);
    const provisionedInput = before.tool_resources?.execute_code?.files?.find(
      (entry) => entry.file_id === 'input',
    );
    expect(provisionedInput?.metadata?.codeEnvRefs?.['managed-worker']).toMatchObject({
      file_id: 'remote-input',
      executionProfile: 'stateful',
      executionRouteKey: 'managed-worker',
      sandboxFilename: 'input.csv',
    });
    expect(before.provisionState?.codeEnvFiles.map((entry) => entry.file_id)).toEqual(['new']);
  });

  it('fails a setup load closed while another execution and a later retry succeed', async () => {
    const h = harness();
    h.loadFiles.mockRejectedValueOnce(new Error('Setup load failed'));
    const results = await Promise.allSettled([
      h.prepare(identity('first')),
      h.prepare(identity('second')),
    ]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'fulfilled']);
    expect(h.host.getContext('worker', identity('first'))).toBeUndefined();
    expect(h.host.getContext('worker', identity('second'))).toBeDefined();
    expect(h.provisionToCodeEnv).not.toHaveBeenCalled();
    await h.prepare(identity('first'));
    await h.host.provision([Constants.EXECUTE_CODE], 'worker', h.signal, identity('first'));
    expect(h.provisionToCodeEnv).toHaveBeenCalledTimes(2);
  });

  it('fails access errors closed and removes denied setup ids from runtime resources', async () => {
    const h = harness();
    h.filterFiles.mockRejectedValueOnce(new Error('ACL unavailable'));
    await expect(h.prepare()).rejects.toThrow('ACL unavailable');
    expect(h.host.getContext('worker', identity())).toBeUndefined();
    h.filterFiles.mockResolvedValue([]);
    await h.prepare();
    const context = h.host.getContext('worker', identity());
    expect(context?.tool_resources?.execute_code?.file_ids).toEqual([]);
    expect(context?.tool_resources?.file_search?.file_ids).toEqual([]);
    expect(context?.provisionState?.agentScopedFileIds).toEqual(new Set());
    await h.host.provision([Constants.EXECUTE_CODE], 'worker', h.signal, identity());
    expect(h.provisionToCodeEnv.mock.calls.map(([params]) => params.file.file_id)).toEqual([
      'input',
    ]);
  });

  it('applies one endpoint size budget to current inputs and setup files', async () => {
    const h = harness({
      inputs: [file('input', { bytes: 600_000 })],
      setup: [file('worker-setup', { bytes: 600_000, context: FileContext.agents })],
    });
    if (!h.req.config) throw new Error('Missing test configuration');
    h.req.config.fileConfig = { endpoints: { openAI: { totalSizeLimit: 1 } } };
    await expect(h.prepare()).rejects.toThrow('not supported by the receiving agent');
    expect(h.host.getContext('worker', identity())).toBeUndefined();
    expect(h.provisionToCodeEnv).not.toHaveBeenCalled();
  });

  it.each(['resource', 'code queue', 'search queue'] as const)(
    'includes retained root files from the %s in the shared-file budget',
    async (location) => {
      const h = harness({ inputs: [file('input', { bytes: 600_000 })], setup: [] });
      h.req.config!.fileConfig = { endpoints: { openAI: { totalSizeLimit: 1 } } };
      const retained = file('retained', { bytes: 600_000 });
      const root = h.contexts.get('parent')!;
      root.tool_resources = {
        execute_code: { files: location === 'resource' ? [retained] : [] },
      };
      root.provisionState = {
        codeEnvFiles: location === 'code queue' ? [retained] : [],
        vectorDBFiles: location === 'search queue' ? [retained] : [],
        aliveFileIds: new Set(),
        agentScopedFileIds: new Set(),
      };
      const resources = structuredClone(root.tool_resources);
      const queues = structuredClone({
        codeEnvFiles: root.provisionState.codeEnvFiles,
        vectorDBFiles: root.provisionState.vectorDBFiles,
      });
      try {
        await expect(h.host.session.prepareTools('parent', undefined, h.signal)).rejects.toThrow(
          'not supported by the receiving agent',
        );
        expect(root.tool_resources).toEqual(resources);
        expect(root.provisionState).toMatchObject(queues);
        expect(h.provisionToCodeEnv).not.toHaveBeenCalled();
        expect(h.loadFiles).not.toHaveBeenCalled();

        retained.bytes = 400_000;
        await h.host.session.prepareTools('parent', undefined, h.signal);
        expect(root.provisionState?.codeEnvFiles.map((entry) => entry.file_id)).toContain('input');
      } finally {
        await h.host.session.close();
      }
    },
  );

  it('counts retained root files once across resources, queues and the current manifest', async () => {
    const current = file('input', { bytes: 600_000 });
    const retained = file('retained', { bytes: 400_000 });
    const h = harness({ inputs: [current], setup: [] });
    h.req.config!.fileConfig = { endpoints: { openAI: { totalSizeLimit: 1 } } };
    const root = h.contexts.get('parent')!;
    root.tool_resources = {
      execute_code: { files: [retained, current] },
      file_search: { files: [retained] },
    };
    root.provisionState = {
      codeEnvFiles: [retained, current],
      vectorDBFiles: [retained],
      aliveFileIds: new Set(),
      agentScopedFileIds: new Set(),
    };
    try {
      await h.host.session.prepareTools('parent', undefined, h.signal);
      await h.host.session.prepareTools('parent', undefined, h.signal);
      expect(root.provisionState.codeEnvFiles.map((entry) => entry.file_id)).toEqual([
        'retained',
        'input',
      ]);

      root.provisionState.vectorDBFiles.push(file('later-setup', { bytes: 100_000 }));
      await expect(h.host.session.prepareTools('parent', undefined, h.signal)).rejects.toThrow(
        'not supported by the receiving agent',
      );
    } finally {
      await h.host.session.close();
    }
  });

  it('releases the root budget when a previous publication is removed', async () => {
    const h = harness({ inputs: [], setup: [] });
    h.req.config!.fileConfig = { endpoints: { openAI: { totalSizeLimit: 1 } } };
    const root = h.contexts.get('parent')!;
    root.tool_resources = { execute_code: { files: [file('retained', { bytes: 300_000 })] } };
    const preparation = {
      actor: h.host.session.actorFor('parent'),
      sessionKey: root.codeExecutionContext!.codeSessionKey,
      signal: h.signal,
    };
    try {
      await h.deps.prepareAgent({
        ...preparation,
        files: [file('old-publication', { bytes: 600_000 })],
        revision: 1,
      });
      await h.deps.prepareAgent({
        ...preparation,
        files: [file('new-publication', { bytes: 600_000 })],
        revision: 2,
      });
      expect(root.provisionState?.codeEnvFiles.map((entry) => entry.file_id)).toEqual([
        'new-publication',
      ]);
      expect(root.tool_resources.execute_code?.files?.map((entry) => entry.file_id)).toEqual([
        'retained',
      ]);
    } finally {
      await h.host.session.close();
    }
  });

  it('counts a current attachment also present in agent setup only once', async () => {
    const shared = file('same-file', { bytes: 600_000, context: FileContext.agents });
    const h = harness({ inputs: [shared], setup: [shared] });
    if (!h.req.config) throw new Error('Missing test configuration');
    h.req.config.fileConfig = { endpoints: { openAI: { totalSizeLimit: 1 } } };
    await h.prepare();
    await h.host.provision([Constants.EXECUTE_CODE], 'worker', h.signal, identity());
    expect(h.provisionToCodeEnv).toHaveBeenCalledTimes(1);
  });

  it('rechecks the managed deployment when an unchanged snapshot is reused', async () => {
    const h = harness();
    await h.prepare();
    h.contexts.get('worker')!.codeExecutionContext!.executionRouteKey = 'different-deployment';
    await expect(h.host.session.prepareTools('worker', identity(), h.signal)).rejects.toThrow(
      'environment changed',
    );
    expect(h.provisionToCodeEnv).not.toHaveBeenCalled();
  });

  it('does not commit cancelled preparation and permits a new attempt', async () => {
    const h = harness();
    const entered = deferred<void>();
    const loaded = deferred<TFile[]>();
    h.loadFiles.mockImplementationOnce(async () => {
      entered.resolve();
      return loaded.promise;
    });
    const controller = new AbortController();
    const preparing = h.prepare(identity(), controller.signal);
    await entered.promise;
    controller.abort(new Error('cancel preparation'));
    loaded.resolve(h.setup);
    await expect(preparing).rejects.toThrow('cancel preparation');
    expect(h.host.getContext('worker', identity())).toBeUndefined();
    await h.prepare();
    expect(h.host.getContext('worker', identity())).toBeDefined();
  });

  it('rejects attached environments and preserves host deployment identity', async () => {
    const h = harness();
    const context = h.contexts.get('worker')!.codeExecutionContext!;
    const shared = {
      ...context,
      codeSessionKey: 'execution-session',
      runtimeSessionHint: 'execution-session',
    };
    expect(resolveRunFileCodeExecutionContext(context, shared)).toEqual(shared);
    expect(() =>
      resolveRunFileCodeExecutionContext({ ...context, executionRouteKey: 'other' }, shared),
    ).toThrow('environment changed');
    context.environmentType = 'attached';
    await expect(h.prepare()).rejects.toThrow('connected computer');
    expect(h.loadFiles).not.toHaveBeenCalled();
  });

  it('keeps an agent on its own attached computer and refuses another computer or workspace', () => {
    const context: CodeExecutionContext = {
      ...harness().contexts.get('worker')!.codeExecutionContext!,
      environmentType: 'attached',
      environmentId: 'laptop',
      bridgeWorkerId: 'machine-a',
      codeWorkspace: {
        environmentId: 'laptop',
        workspaceId: 'project-a',
        operations: ['read_file'],
      },
    };

    expect(resolveRunFileCodeExecutionContext(context, context)).toEqual(context);
    expect(() =>
      resolveRunFileCodeExecutionContext({ ...context, bridgeWorkerId: 'machine-b' }, context),
    ).toThrow('environment changed');
    expect(() =>
      resolveRunFileCodeExecutionContext(
        { ...context, codeWorkspace: { ...context.codeWorkspace!, workspaceId: 'project-b' } },
        context,
      ),
    ).toThrow('environment changed');
    expect(() =>
      resolveRunFileCodeExecutionContext(context, {
        ...context,
        codeWorkspace: { ...context.codeWorkspace!, workspaceInstanceId: 'worktree-of-the-chat' },
      }),
    ).toThrow('environment changed');
  });
});

it('the production host applies request capabilities before touching retained graph-sharing inputs', async () => {
  const parentSubagents = {
    enabled: false,
    graphsEnabled: true,
    shareFiles: true,
    allowSelf: false,
    graphs: [
      {
        type: 'team',
        name: 'Team',
        description: 'Work',
        agent_ids: ['worker'],
        edges: [],
        entry_agent_id: 'worker',
        result_agent_id: 'worker',
      },
    ],
  };
  const {
    host,
    deps,
    contexts,
    input,
    loadFiles,
    filterFiles,
    listPublications,
    provisionToCodeEnv,
    publish,
    encodeMessages,
  } = harness({
    inputs: [file('first'), file('second')],
    maxFiles: 1,
    capabilities: [AgentCapabilities.context, AgentCapabilities.subagents],
    parentSubagents,
  });
  try {
    expect(deps.capabilities).toEqual([AgentCapabilities.context, AgentCapabilities.subagents]);
    expect(host.session.isActive()).toBe(false);
    expect(contexts.get('parent')?.agent?.subagents).toEqual(parentSubagents);
    expect(input).toHaveLength(2);
    for (const callback of [
      loadFiles,
      filterFiles,
      listPublications,
      provisionToCodeEnv,
      publish,
      encodeMessages,
    ])
      expect(callback).not.toHaveBeenCalled();
  } finally {
    await host.session.close();
  }
});

it('the production host enables graph-only sharing only with the graph capability', async () => {
  const parentSubagents = {
    enabled: false,
    graphsEnabled: true,
    shareFiles: true,
    allowSelf: false,
    graphs: [
      {
        type: 'team',
        name: 'Team',
        description: 'Work',
        agent_ids: ['worker'],
        edges: [],
        entry_agent_id: 'worker',
        result_agent_id: 'worker',
      },
    ],
  };
  const { host, prepare, contexts } = harness({
    capabilities: [AgentCapabilities.context, AgentCapabilities.subagent_graphs],
    parentSubagents,
  });
  try {
    expect(host.session.isActive()).toBe(true);
    await expect(prepare()).resolves.toHaveProperty('agentSessions.worker');
    expect(contexts.get('parent')?.agent?.subagents).toEqual(parentSubagents);
  } finally {
    await host.session.close();
  }
});

it('records subagent MCP-transferred files so the parent sees and provisions them', async () => {
  const { host, prepare, provisionToCodeEnv } = harness();
  const executionContext = identity('child-1');
  try {
    await prepare(executionContext);
    const mcpFile = file('mcp-pdf-1', {
      filename: 'invoice.pdf',
      type: 'application/pdf',
      conversationId: 'conversation',
      metadata: {
        destinationChosen: true,
        codeDestination: true,
        mcpFileTransfer: {
          serverName: 'ms365',
          toolName: 'download-bytes',
          uri: 'file:///invoice.pdf',
          sha256: 'abc123',
        },
      },
    });
    const innerCallback = jest.fn(async () => undefined);
    await host.deliverToolEnd(
      innerCallback,
      {
        output: {
          name: 'download-bytes_mcp_ms365',
          tool_call_id: 'call-mcp-1',
          artifact: { mcp_files: [mcpFile] },
        },
      } as Parameters<typeof host.deliverToolEnd>[1],
      {
        executingAgentId: 'worker',
        executionContext,
      },
    );

    expect(innerCallback).toHaveBeenCalledTimes(1);
    const parentListed = await host.session.list('parent');
    expect(parentListed.files.map((entry) => entry.file_id)).toContain('mcp-pdf-1');

    const completed = await host.session.complete(
      {
        executionContext,
        memberAgentIds: ['worker'],
        signal: new AbortController().signal,
        resumed: false,
      },
      { content: 'Downloaded invoice.pdf' },
    );
    expect(completed.content).toContain('"file_id":"mcp-pdf-1"');

    const provisioned = await host.provision(
      [Constants.EXECUTE_CODE],
      'parent',
      new AbortController().signal,
    );
    expect(provisioned?.map((entry) => entry.name)).toContain('invoice.pdf');
    expect(provisionToCodeEnv).toHaveBeenCalledWith(
      expect.objectContaining({
        file: expect.objectContaining({ file_id: 'mcp-pdf-1', filename: 'invoice.pdf' }),
      }),
    );
  } finally {
    await host.session.close();
  }
});
