jest.mock('../prewarm', () => ({ markSandboxReady: jest.fn() }));

import { z } from 'zod';
import { ToolMessage } from '@librechat/agents/langchain';
import { tool } from '@librechat/agents/langchain/tools';
import type {
  SubagentExecutionContext,
  ToolExecuteBatchRequest,
  ToolExecuteResult,
} from '@librechat/agents';
import { FileContext } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import type { CodeExecutionContext } from '../execution';
import type { ToolExecuteOptions } from '../handlers';
import { createProvisionFilesCallback } from '~/files/provision/callback';
import { createFileProvisionRecovery } from '~/files/operations';
import { RagEmbeddingError } from '~/files/rag/errors';
import { createToolExecuteHandler } from '../handlers';
import { RunFileAccessError } from './members';

const identity: SubagentExecutionContext = {
  rootRunId: 'run',
  hookSessionId: 'run',
  depth: 1,
  ancestry: [
    {
      subagentRunId: 'child-execution',
      subagentType: 'worker',
      subagentKind: 'agent',
      subagentAgentId: 'worker',
      parentRunId: 'run',
      parentAgentId: 'parent',
      parentToolCallId: 'spawn-call',
    },
  ],
};

function setup(context?: Partial<CodeExecutionContext>, toolName = 'execute_code') {
  const signal = new AbortController().signal;
  const calls: string[] = [];
  const prepareTools = jest.fn(async () => {
    calls.push('prepare');
  });
  const provisionFiles = jest.fn(async () => {
    calls.push('provision');
  });
  const loadedTool = tool(async () => '', {
    name: toolName,
    description: 'Execute code',
    schema: z.object({ code: z.string() }),
  });
  const invoke = jest.spyOn(loadedTool, 'invoke').mockImplementation(async () => {
    calls.push('invoke');
    return new ToolMessage({
      content: 'Created results.csv',
      tool_call_id: 'code-call',
      artifact: { session_id: 'child-sandbox', files: [{ id: 'output', name: 'results.csv' }] },
    });
  });
  const loadTools = jest.fn<
    ReturnType<ToolExecuteOptions['loadTools']>,
    Parameters<ToolExecuteOptions['loadTools']>
  >(async () => {
    calls.push('load');
    return {
      loadedTools: [loadedTool],
      configurable: {
        executionContext: { spoofed: true },
        codeExecutionContext: {
          baseUrl: 'https://sandbox.invalid',
          codeSessionKey: 'private-child-partition',
          runtimeSessionHint: 'private-child-runtime',
          executionProfile: 'stateful',
          statefulSessions: true,
          ...context,
        },
      },
    };
  });
  const toolEndCallback = jest.fn(async () => {
    calls.push('capture');
  });
  let queue = Promise.resolve();
  const withCodeExecution: NonNullable<ToolExecuteOptions['runFiles']>['withCodeExecution'] = (
    _agentId,
    _context,
    _signal,
    execute,
  ) => {
    const result = queue.then(async () => {
      calls.push('enter');
      try {
        return await execute();
      } finally {
        calls.push('leave');
      }
    });
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
  const handler = createToolExecuteHandler({
    runFiles: { isActive: () => true, prepareTools, withCodeExecution },
    loadTools,
    provisionFiles,
    toolEndCallback,
  });
  const execute = (
    executionContext = identity,
    toolCalls: ToolExecuteBatchRequest['toolCalls'] = [
      {
        id: 'code-call',
        name: toolName,
        args: { code: 'print("results")' },
        runtimeSessionHint: 'parent-runtime',
      },
    ],
  ) =>
    new Promise<ToolExecuteResult[]>((resolve, reject) => {
      const request = {
        agentId: 'worker',
        executionContext,
        configurable: { run_id: 'run', executionContext: { inherited: true } },
        metadata: { run_id: 'run', executionContext: { inherited: true } },
        toolCalls,
        signal,
        resolve,
        reject,
      } as ToolExecuteBatchRequest & { executionContext: SubagentExecutionContext };
      void handler.handle('on_tool_execute', request);
    });
  return {
    execute,
    calls,
    signal,
    prepareTools,
    provisionFiles,
    loadTools,
    invoke,
    toolEndCallback,
  };
}

describe('shared-file event execution identity', () => {
  it('authorizes before provisioning and overwrites inherited tool and artifact identities', async () => {
    const test = setup();
    expect((await test.execute())[0].status).toBe('success');
    expect(test.calls).toEqual([
      'prepare',
      'provision',
      'load',
      'enter',
      'invoke',
      'capture',
      'leave',
    ]);
    expect(test.prepareTools).toHaveBeenCalledWith('worker', identity, test.signal, 'refresh');
    expect(test.provisionFiles).toHaveBeenCalledWith(
      ['execute_code'],
      'worker',
      test.signal,
      identity,
    );
    expect(test.loadTools).toHaveBeenCalledWith(
      ['execute_code'],
      'worker',
      expect.objectContaining({ executionContext: identity }),
      undefined,
      test.signal,
      identity,
    );
    expect(test.invoke).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        configurable: expect.objectContaining({ executionContext: identity }),
        metadata: expect.objectContaining({ executionContext: identity }),
        toolCall: expect.objectContaining({ _runtime_session_hint: 'private-child-runtime' }),
      }),
    );
    expect(test.toolEndCallback).toHaveBeenCalledWith(
      expect.objectContaining({
        output: expect.objectContaining({ artifact: expect.any(Object) }),
      }),
      expect.objectContaining({ executionContext: identity, executingAgentId: 'worker' }),
    );
  });

  it.each(['calculator', 'web_search', 'weather_mcp_example'])(
    'prepares the authorized snapshot before unrelated %s batches execute',
    async (toolName) => {
      const test = setup(undefined, toolName);
      expect((await test.execute())[0].status).toBe('success');
      expect((await test.execute())[0].status).toBe('success');
      expect(test.prepareTools).toHaveBeenCalledTimes(2);
      expect(test.prepareTools).toHaveBeenCalledWith('worker', identity, test.signal, 'snapshot');
      expect(test.calls.slice(0, 4)).toEqual(['prepare', 'provision', 'load', 'invoke']);
      expect(test.calls).not.toContain('enter');
    },
  );

  it.each([
    'execute_code',
    'bash_tool',
    'run_tools_with_code',
    'run_tools_with_bash',
    'create_file',
    'edit_file',
    'read_file',
    'write_file',
    'search_workspace',
    'list_workspace_files',
    'file_search',
    'image_gen_oai',
    'image_edit_oai',
    'gemini_image_gen',
  ])('refreshes publications before the %s file consumer loads', async (toolName) => {
    const test = setup(undefined, toolName);
    test.prepareTools.mockRejectedValueOnce(new Error('Publication refresh failed'));
    const [result] = await test.execute();
    expect(result.status).toBe('error');
    expect(result.errorMessage).toMatch(/files could not be prepared/);
    expect(test.prepareTools).toHaveBeenCalledWith('worker', identity, test.signal, 'refresh');
    expect(test.provisionFiles).not.toHaveBeenCalled();
    expect(test.loadTools).not.toHaveBeenCalled();
  });

  it('loads only the independent tool when a publication refresh fails', async () => {
    const test = setup(undefined, 'web_search');
    test.prepareTools.mockRejectedValueOnce(new Error('Publication refresh failed'));
    const results = await test.execute(identity, [
      { id: 'search', name: 'web_search', args: { query: 'related work' } },
      { id: 'files', name: 'file_search', args: { query: 'uploaded report' } },
    ]);
    expect(results.map((result) => result.status)).toEqual(['success', 'error']);
    expect(results[1].errorMessage).toMatch(/files could not be prepared/);
  });

  it.each(['execute_code', 'calculator'])(
    'stops before loading or executing %s when the child grant is denied',
    async (toolName) => {
      const test = setup(undefined, toolName);
      test.prepareTools.mockRejectedValueOnce(new RunFileAccessError('Execution grant denied'));
      const [result] = await test.execute();
      expect(result.status).toBe('error');
      expect(result.errorMessage).toMatch(/agent could not be verified/);
      expect(test.provisionFiles).not.toHaveBeenCalled();
      expect(test.loadTools).not.toHaveBeenCalled();
      expect(test.invoke).not.toHaveBeenCalled();
    },
  );

  it('holds the code queue through artifact capture before another call can mutate the sandbox', async () => {
    const test = setup();
    let finishCapture: () => void = () => undefined;
    const captured = new Promise<void>((resolve) => {
      finishCapture = resolve;
    });
    let captureStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      captureStarted = resolve;
    });
    test.toolEndCallback.mockImplementationOnce(async () => {
      test.calls.push('capture');
      captureStarted();
      await captured;
    });
    const completion = test.execute(identity, [
      { id: 'one', name: 'execute_code', args: { code: 'first' } },
      { id: 'two', name: 'execute_code', args: { code: 'second' } },
    ]);
    await started;
    expect(test.invoke).toHaveBeenCalledTimes(1);
    expect(test.calls).not.toContain('leave');
    finishCapture();
    expect((await completion).map((result) => result.status)).toEqual(['success', 'success']);
    expect(test.calls.slice(3)).toEqual([
      'enter',
      'invoke',
      'capture',
      'leave',
      'enter',
      'invoke',
      'capture',
      'leave',
    ]);
  });

  it('rejects background code before it can bypass the file generation queue', async () => {
    const test = setup();
    const [result] = await test.execute(identity, [
      {
        id: 'background',
        name: 'execute_code',
        args: { code: 'write()', run_in_background: true },
      },
    ]);
    expect(result.status).toBe('error');
    expect(result.errorMessage).toContain('foreground execution');
    expect(test.invoke).not.toHaveBeenCalled();
    expect(test.toolEndCallback).not.toHaveBeenCalled();
  });

  it.each([{ runtimeSessionHint: undefined }, { environmentType: 'attached' as const }])(
    'fails closed without a managed child sandbox (%j)',
    async (context) => {
      const test = setup(context);
      const [result] = await test.execute();
      expect(result.status).toBe('error');
      expect(result.errorMessage).toContain('no isolated file workspace');
      expect(test.invoke).not.toHaveBeenCalled();
      expect(test.toolEndCallback).not.toHaveBeenCalled();
    },
  );

  it('appends the oversized-file provisioning notice to code tool outputs without affecting non-code tools', async () => {
    const oversized = {
      file_id: 'big-pdf',
      filename: 'scan.pdf',
      filepath: '/uploads/scan.pdf',
      type: 'application/pdf',
      user: 'user-1',
      object: 'file',
      bytes: 60 * 1024 * 1024,
      embedded: false,
      usage: 0,
      context: FileContext.message_attachment,
    } as TFile;
    const provisionFiles = createProvisionFilesCallback({
      req: { user: { id: 'user-1' } } as never,
      fileStorage: {
        recovery: createFileProvisionRecovery(),
        acquireFileProvision: jest.fn(async () => true),
        releaseFileProvision: jest.fn(async () => true),
        commitFileProvision: jest.fn(async () => true),
      },
      agentToolContexts: new Map([
        [
          'worker',
          {
            provisionState: {
              codeEnvFiles: [oversized],
              vectorDBFiles: [],
              aliveFileIds: new Set(),
              agentScopedFileIds: new Set(),
            },
          },
        ],
      ]),
      provisionToCodeEnv: jest.fn(async ({ onUploadStart }) => {
        onUploadStart?.();
        onUploadStart?.('rejected');
        throw Object.assign(new Error('413'), { isAxiosError: true, response: { status: 413 } });
      }) as never,
      provisionToVectorDB: jest.fn() as never,
      updateFile: jest.fn(async () => ({})),
      updateCodeEnvRef: jest.fn(async () => ({})),
      addEmbeddedEntity: jest.fn(async () => ({})),
    });
    const codeTool = tool(async () => 'stdout:\n4', {
      name: 'execute_code',
      description: 'Execute code',
      schema: z.object({ code: z.string() }),
    });
    const searchTool = tool(async () => 'search results', {
      name: 'web_search',
      description: 'Search',
      schema: z.object({ query: z.string() }),
    });
    const handler = createToolExecuteHandler({
      loadTools: async () => ({ loadedTools: [codeTool, searchTool] }),
      provisionFiles,
    });

    const results = await new Promise<ToolExecuteResult[]>((resolve, reject) => {
      void handler.handle('on_tool_execute', {
        agentId: 'worker',
        toolCalls: [
          { id: 'c1', name: 'execute_code', args: { code: 'print(2+2)' } },
          { id: 's1', name: 'web_search', args: { query: 'test' } },
        ],
        resolve,
        reject,
      });
    });

    expect(results[0]).toMatchObject({
      toolCallId: 'c1',
      status: 'success',
      content: expect.stringContaining('"scan.pdf" (60 MB)'),
    });
    expect(results[0].content).toContain('stdout:\n4');
    expect(results[1]).toMatchObject({
      toolCallId: 's1',
      status: 'success',
      content: 'search results',
    });
  });

  it('screens oversized-file provisioning notices through the tool output PII filter', async () => {
    const oversized = {
      file_id: 'pii-pdf',
      filename: 'PROTECTED-SCAN.pdf',
      filepath: '/uploads/PROTECTED-SCAN.pdf',
      type: 'application/pdf',
      user: 'user-1',
      object: 'file',
      bytes: 60 * 1024 * 1024,
      embedded: false,
      usage: 0,
      context: FileContext.message_attachment,
    } as TFile;
    const provisionFiles = createProvisionFilesCallback({
      req: { user: { id: 'user-1' } } as never,
      fileStorage: {
        recovery: createFileProvisionRecovery(),
        acquireFileProvision: jest.fn(async () => true),
        releaseFileProvision: jest.fn(async () => true),
        commitFileProvision: jest.fn(async () => true),
      },
      agentToolContexts: new Map([
        [
          'worker',
          {
            provisionState: {
              codeEnvFiles: [oversized],
              vectorDBFiles: [],
              aliveFileIds: new Set(),
              agentScopedFileIds: new Set(),
            },
          },
        ],
      ]),
      provisionToCodeEnv: jest.fn(async ({ onUploadStart }) => {
        onUploadStart?.();
        onUploadStart?.('rejected');
        throw Object.assign(new Error('413'), { isAxiosError: true, response: { status: 413 } });
      }) as never,
      provisionToVectorDB: jest.fn() as never,
      updateFile: jest.fn(async () => ({})),
      updateCodeEnvRef: jest.fn(async () => ({})),
      addEmbeddedEntity: jest.fn(async () => ({})),
    });
    const codeTool = tool(async () => 'stdout:\n4', {
      name: 'execute_code',
      description: 'Execute code',
      schema: z.object({ code: z.string() }),
    });
    const handler = createToolExecuteHandler({
      loadTools: async () => ({ loadedTools: [codeTool] }),
      provisionFiles,
    });

    const results = await new Promise<ToolExecuteResult[]>((resolve, reject) => {
      void handler.handle('on_tool_execute', {
        agentId: 'worker',
        configurable: {
          req: {
            user: { id: 'user-1' },
            config: {
              filters: {
                toolArguments: {
                  pii: {
                    fields: ['output'],
                    starterPatterns: [],
                    customPatterns: [
                      {
                        id: 'protected-output',
                        label: 'protected output',
                        regex: 'PROTECTED-[A-Z-]+',
                      },
                    ],
                  },
                },
              },
            },
          },
        },
        toolCalls: [{ id: 'c1', name: 'execute_code', args: { code: 'print(2+2)' } }],
        resolve,
        reject,
      });
    });

    expect(results[0].status).toBe('error');
    expect(String(results[0].content)).not.toContain('PROTECTED-SCAN');
    expect(String(results[0].errorMessage ?? '')).not.toContain('PROTECTED-SCAN');
  });
});

describe('files a tool call needs that did not arrive', () => {
  const file = (overrides: Partial<TFile>) =>
    ({
      file_id: 'report',
      filename: 'report.csv',
      filepath: '/uploads/report.csv',
      type: 'text/csv',
      user: 'user-1',
      object: 'file',
      bytes: 10,
      embedded: false,
      usage: 0,
      context: FileContext.message_attachment,
      ...overrides,
    }) as TFile;

  function build({
    upload,
    embed = async () => ({ embedded: true, fileUpdate: {} }),
    vectorDBFiles = [],
    signal,
    configurable,
    loadTools,
  }: {
    loadTools?: ToolExecuteOptions['loadTools'];
    upload: () => Promise<unknown>;
    embed?: () => Promise<unknown>;
    vectorDBFiles?: TFile[];
    signal?: AbortSignal;
    configurable?: Record<string, unknown>;
  }) {
    const ran: string[] = [];
    const loadedTools = ['execute_code', 'file_search', 'web_search'].map((name) => {
      const loaded = tool(async () => `${name} ran`, {
        name,
        description: name,
        schema: z.object({}).passthrough(),
      });
      const invoke = loaded.invoke.bind(loaded);
      jest.spyOn(loaded, 'invoke').mockImplementation(async (...args) => {
        ran.push(name);
        return invoke(...args);
      });
      return loaded;
    });
    const handler = createToolExecuteHandler({
      loadTools: loadTools ?? (async () => ({ loadedTools, configurable })),
      provisionFiles: createProvisionFilesCallback({
        req: { user: { id: 'user-1' } } as never,
        fileStorage: {
          recovery: createFileProvisionRecovery(),
          acquireFileProvision: jest.fn(async () => true),
          releaseFileProvision: jest.fn(async () => true),
          commitFileProvision: jest.fn(async () => true),
        },
        agentToolContexts: new Map([
          [
            'worker',
            {
              provisionState: {
                codeEnvFiles: [file({})],
                vectorDBFiles,
                aliveFileIds: new Set(),
                agentScopedFileIds: new Set(),
              },
            },
          ],
        ]),
        provisionToCodeEnv: upload as never,
        provisionToVectorDB: embed as never,
        updateFile: jest.fn(async () => ({})),
        updateCodeEnvRef: jest.fn(async () => ({})),
        addEmbeddedEntity: jest.fn(async () => ({})),
      }),
    });
    const execute = (toolCalls: ToolExecuteBatchRequest['toolCalls']) =>
      new Promise<ToolExecuteResult[]>((resolve, reject) => {
        void handler.handle('on_tool_execute', {
          agentId: 'worker',
          metadata: { run_id: 'run', thread_id: 'conversation' },
          toolCalls,
          signal,
          resolve,
          reject,
        } as ToolExecuteBatchRequest);
      });
    return { execute, ran };
  }

  const refuse = async () => {
    throw new Error('connect ECONNREFUSED http://code.internal:8000/upload');
  };
  const store = async () => ({
    referenceSet: { codeEnvRefs: {} },
    refUpdate: {
      file_id: 'report',
      routeKey: 'default',
      ref: { kind: 'user', id: 'user-1', storage_session_id: 'sess-1', file_id: 'remote-1' },
    },
    sandboxFilename: 'report.csv',
  });

  it('answers the code call with the missing file and runs the rest of the batch', async () => {
    const { execute, ran } = build({ upload: refuse });

    const [code, search] = await execute([
      { id: 'c1', name: 'execute_code', args: { code: 'print(1)' } },
      { id: 's1', name: 'web_search', args: { query: 'test' } },
    ]);

    expect(code).toMatchObject({ toolCallId: 'c1', status: 'error', content: '' });
    expect(code.errorMessage).toBe(
      'This tool was not run. These files could not be handed to the code environment and are not available there: "report.csv".',
    );
    expect(search).toMatchObject({ toolCallId: 's1', status: 'success' });
    expect(ran).toEqual(['web_search']);
  });

  it('keeps the wording of a rate limit', async () => {
    const { execute, ran } = build({
      upload: async () => {
        throw Object.assign(new Error('Code API rate limit reached while uploading.'), {
          code: 'CODE_API_RATE_LIMITED',
          status: 429,
          retryAfterMs: 30_000,
        });
      },
    });

    const [code] = await execute([{ id: 'c1', name: 'execute_code', args: { code: '1' } }]);

    expect(code.errorMessage).toBe(
      'This tool was not run. The code environment has reached its rate limit for uploads, so these files are not available there yet: "report.csv". Try again in 30 seconds.',
    );
    expect(ran).toEqual([]);
  });

  it('runs the code call with its file when only the search file is missing', async () => {
    const { execute, ran } = build({
      upload: store,
      embed: refuse,
      vectorDBFiles: [file({ file_id: 'manual', filename: 'manual.pdf' })],
    });

    const [code, search] = await execute([
      { id: 'c1', name: 'execute_code', args: { code: 'print(1)' } },
      { id: 's1', name: 'file_search', args: { query: 'test' } },
    ]);

    expect(code).toMatchObject({ status: 'success', content: 'execute_code ran' });
    expect(search.errorMessage).toBe(
      'This tool was not run. These files could not be prepared for file search and cannot be searched: "manual.pdf".',
    );
    expect(ran).toEqual(['execute_code']);
  });

  it('runs the search on the other files and names the one the RAG API turned down', async () => {
    let embeds = 0;
    const { execute, ran } = build({
      upload: store,
      embed: async () => {
        if (embeds++ === 1) {
          throw new RagEmbeddingError('RAG_EMBEDDING_REFUSED', { fileRefused: true });
        }
        return { embedded: true, fileUpdate: {} };
      },
      vectorDBFiles: [
        file({ file_id: 'good', filename: 'good.txt' }),
        file({ file_id: 'bad', filename: 'bad.txt' }),
      ],
    });

    const [search, web] = await execute([
      { id: 'f1', name: 'file_search', args: { query: 'test' } },
      { id: 's1', name: 'web_search', args: { query: 'test' } },
    ]);

    expect(search).toMatchObject({ toolCallId: 'f1', status: 'success' });
    expect(search.content).toBe(
      'file_search ran\n\n---\nNote: These files could not be prepared for file search and were not searched: "bad.txt" (file ID: bad). Only the other files were eligible for file search.',
    );
    expect(web.content).toBe('web_search ran');
    expect(ran.sort()).toEqual(['file_search', 'web_search']);
  });

  it('does not start a background call without its file', async () => {
    const { execute, ran } = build({
      upload: refuse,
      configurable: {
        backgroundToolNames: ['execute_code'],
        req: { user: { id: 'user-1' }, body: {} },
      },
    });

    const [code] = await execute([
      { id: 'c1', name: 'execute_code', args: { code: '1', run_in_background: true } },
    ]);

    expect(code).toMatchObject({ status: 'error', content: '' });
    expect(code.errorMessage).toContain('"report.csv"');
    expect(ran).toEqual([]);
  });

  it('still ends the batch when the person stops it', async () => {
    const controller = new AbortController();
    const { execute, ran } = build({
      signal: controller.signal,
      upload: async () => {
        controller.abort(new Error('stopped by the person'));
        return refuse();
      },
    });

    await expect(
      execute([{ id: 'c1', name: 'execute_code', args: { code: '1' } }]),
    ).rejects.toThrow('stopped by the person');
    expect(ran).toEqual([]);
  });

  it('leaves a stored skill file readable', async () => {
    const { execute } = build({ upload: refuse });

    const [skill, sandbox] = await execute([
      { id: 'r1', name: 'read_file', args: { path: 'skills/reports/guide.md' } },
      { id: 'r2', name: 'read_file', args: { path: '/mnt/data/report.csv' } },
    ]);

    expect(skill.errorMessage ?? '').not.toContain('This tool was not run');
    expect(sandbox.errorMessage).toContain('This tool was not run');
  });

  it('keeps filenames out of results when the loader cannot supply the output filter', async () => {
    const { execute } = build({
      upload: refuse,
      loadTools: async () => {
        throw new Error('Loader unavailable');
      },
    });
    const results = await execute([
      { id: 'code', name: 'execute_code', args: { code: '1' } },
      { id: 'web', name: 'web_search', args: { query: 'example' } },
    ]);
    expect(results.map((result) => result.status)).toEqual(['error', 'error']);
    expect(JSON.stringify(results)).not.toContain('report.csv');
  });

  it('screens the names of missing files through the tool output PII filter', async () => {
    const { execute } = build({
      upload: refuse,
      configurable: {
        req: {
          user: { id: 'user-1' },
          config: {
            filters: {
              toolArguments: {
                pii: {
                  fields: ['output'],
                  starterPatterns: [],
                  customPatterns: [{ id: 'report', label: 'report', regex: 'report\\.csv' }],
                },
              },
            },
          },
        },
      },
    });

    const [code] = await execute([{ id: 'c1', name: 'execute_code', args: { code: '1' } }]);

    expect(code.status).toBe('error');
    expect(code.errorMessage).not.toContain('report.csv');
  });
});
