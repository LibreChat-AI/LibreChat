import { Constants } from '@librechat/agents';
import { ErrorTypes, FileSources, FileContext, EToolResources } from 'librechat-data-provider';
import type {
  FileProvisionClaim,
  FileProvisionCommit,
  FileStorageClaim,
} from '@librechat/data-schemas';
import type { SubagentExecutionContext } from '@librechat/agents';
import type { CodeEnvRef, TFile } from 'librechat-data-provider';
import type { ProvisionCallbackDeps, ProvisionToolContext } from './callback';
import type { ProvisionState } from '~/agents/resources';
import type { CodeFileAgent } from '../code/queued';
import type { ServerRequest } from '~/types';
import {
  createProvisionFilesCallback,
  createGeneratedFileQueue,
  FilesUnavailableError,
  getOversizedFiles,
  getProvisionedFileNotice,
} from './callback';
import { createFileProvisionRecovery, withFileProvisioning } from '../operations';
import { mergeCodeFilesIntoContext } from '~/agents/codeFilesSession';
import { getProjectFileOwner, markProjectFile } from '../rag/owner';
import { prepareQueuedCodeFileContext } from '../code/queued';
import { createSubagentCodeRouting } from '~/code/targets';
import { createCodeApiUploadRegistry } from '~/utils';
import { RagEmbeddingError } from '../rag/errors';

jest.mock('@librechat/data-schemas', () => ({
  logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));

const req = { user: { id: 'user-1' } } as ServerRequest;

function wrapUpload<TArgs extends unknown[], T>(
  mock: jest.MockInstance<Promise<T>, TArgs>,
  run: (execute: () => Promise<T>) => Promise<T>,
): void {
  const original = mock.getMockImplementation();
  if (!original) throw new Error('Missing upload implementation');
  mock.mockImplementation((...args: TArgs) => run(() => original(...args)));
}

function makeFile(overrides: Partial<TFile> = {}): TFile {
  return {
    file_id: 'file-1',
    filename: 'data.csv',
    filepath: '/uploads/data.csv',
    type: 'text/csv',
    user: 'user-1',
    object: 'file',
    bytes: 10,
    embedded: false,
    usage: 0,
    context: FileContext.message_attachment,
    ...overrides,
  } as TFile;
}

async function getUnavailable(provisioning: Promise<unknown>): Promise<FilesUnavailableError> {
  const error = await provisioning.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof FilesUnavailableError)) {
    throw new Error('Expected the files to be unavailable', { cause: error });
  }
  return error;
}

function state(
  codeEnvFiles: TFile[],
  vectorDBFiles: TFile[],
  agentScopedFileIds: string[] = [],
): ProvisionState {
  return {
    codeEnvFiles,
    vectorDBFiles,
    aliveFileIds: new Set<string>(),
    agentScopedFileIds: new Set(agentScopedFileIds),
  };
}

function buildHarness({
  contexts,
  codeImpl,
  vectorImpl,
  resolveExecutionContext,
}: {
  contexts: Array<[string, ProvisionToolContext]>;
  codeImpl?: jest.Mock;
  vectorImpl?: jest.Mock;
  resolveExecutionContext?: Parameters<
    typeof createProvisionFilesCallback
  >[0]['resolveExecutionContext'];
}) {
  const provisionToCodeEnv: jest.MockedFunction<ProvisionCallbackDeps['provisionToCodeEnv']> =
    codeImpl ??
    jest.fn<
      ReturnType<ProvisionCallbackDeps['provisionToCodeEnv']>,
      Parameters<ProvisionCallbackDeps['provisionToCodeEnv']>
    >(async ({ file, sandboxFilename }) => ({
      referenceSet: {
        codeEnvRefs: {
          default: {
            kind: 'user',
            id: 'u1',
            storage_session_id: 'sess-1',
            file_id: 'remote-1',
          },
        },
      },
      refUpdate: {
        file_id: file.file_id,
        routeKey: 'default',
        ref: { kind: 'user', id: 'u1', storage_session_id: 'sess-1', file_id: 'remote-1' },
      },
      /* Mirrors the service: the sandbox stores a converted image under a corrected
       * extension, so the name the model is told is not always the record's. */
      sandboxFilename: sandboxFilename ?? file.filename,
    }));
  const provisionToVectorDB: jest.MockedFunction<ProvisionCallbackDeps['provisionToVectorDB']> =
    vectorImpl ??
    jest.fn<
      ReturnType<ProvisionCallbackDeps['provisionToVectorDB']>,
      Parameters<ProvisionCallbackDeps['provisionToVectorDB']>
    >(async ({ file }) => ({
      embedded: true,
      fileUpdate: { file_id: file.file_id, embedded: true },
    }));
  const updateFile = jest.fn(
    async (_update: Parameters<ProvisionCallbackDeps['updateFile']>[0]): Promise<unknown> => ({}),
  );
  const updateCodeEnvRef = jest.fn(
    async (
      _update: Parameters<ProvisionCallbackDeps['updateCodeEnvRef']>[0],
    ): Promise<unknown> => ({}),
  );
  const addEmbeddedEntity = jest.fn(
    async (
      _update: Parameters<ProvisionCallbackDeps['addEmbeddedEntity']>[0],
    ): Promise<unknown> => ({}),
  );
  const fileStorage = {
    recovery: createFileProvisionRecovery(),
    acquireFileProvision: jest.fn(async (_claim: FileProvisionClaim) => true),
    releaseFileProvision: jest.fn(async (_claim: FileStorageClaim) => true),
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
  };
  const agentToolContexts = new Map<string, ProvisionToolContext>(contexts);

  return {
    provisionToCodeEnv,
    provisionToVectorDB,
    updateFile,
    updateCodeEnvRef,
    addEmbeddedEntity,
    agentToolContexts,
    fileStorage,
    provisionFiles: createProvisionFilesCallback({
      req,
      fileStorage,
      agentToolContexts,
      provisionToCodeEnv: provisionToCodeEnv as never,
      provisionToVectorDB: provisionToVectorDB as never,
      updateFile,
      updateCodeEnvRef,
      addEmbeddedEntity,
      resolveExecutionContext,
    }),
  };
}

describe('createProvisionFilesCallback', () => {
  it.each(['primer', 'callback'] as const)(
    'recovers the canonical ref across producers when the %s uploads first',
    async (first) => {
      const oldRef: CodeEnvRef = {
        kind: 'user',
        id: 'user-1',
        storage_session_id: 'other-session',
        file_id: 'other-file',
        executionProfile: 'stateful',
      };
      const userId = 'user-1';
      const file = makeFile({ metadata: { codeEnvRef: oldRef, destinationChosen: false } });
      const provisionState = state([file], []);
      const h = buildHarness({ contexts: [['agent-a', { provisionState }]] });
      const ref: CodeEnvRef = {
        kind: 'user',
        id: 'user-1',
        storage_session_id: 'stored-session',
        file_id: 'stored-file',
        sandboxFilename: 'stored.csv',
      };
      h.provisionToCodeEnv.mockResolvedValue({
        referenceSet: { codeEnvRefs: { default: ref } },
        refUpdate: { file_id: file.file_id, routeKey: 'default', ref },
        sandboxFilename: ref.sandboxFilename!,
      });
      const upload = jest.fn(async () => ({
        value: ref,
        commit: { code: { routeKey: 'default', ref } },
      }));
      const primer = () =>
        withFileProvisioning({
          file,
          userId,
          storage: h.fileStorage,
          destination: JSON.stringify(['code', 'default', 'user', userId, null, file.filename]),
          operation: upload,
        });
      const callback = () => h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
      h.fileStorage.commitFileProvision.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
      await expect(first === 'primer' ? primer() : callback()).rejects.toThrow();
      const claim = h.fileStorage.acquireFileProvision.mock.calls[0][0];
      if (first === 'primer') {
        await expect(callback()).resolves.toEqual([
          {
            id: ref.file_id,
            resource_id: ref.id,
            storage_session_id: ref.storage_session_id,
            name: ref.sandboxFilename,
            kind: ref.kind,
          },
        ]);
        expect(h.provisionToCodeEnv).not.toHaveBeenCalled();
        expect(file.metadata).toMatchObject({
          destinationChosen: false,
          codeEnvRefs: { default: ref, stateful: oldRef },
        });
        expect(provisionState.codeEnvFiles).toEqual([]);
      } else {
        await expect(primer()).resolves.toEqual(ref);
        expect(upload).not.toHaveBeenCalled();
      }
      expect(h.fileStorage.acquireFileProvision).toHaveBeenCalledTimes(1);
      expect(h.fileStorage.commitFileProvision).toHaveBeenLastCalledWith(
        expect.objectContaining({ claim, code: expect.objectContaining({ ref }) }),
      );
      expect(h.fileStorage.releaseFileProvision).toHaveBeenCalledWith(claim);
    },
  );

  describe.each(['code', 'vector'] as const)('%s provisioning claims', (destination) => {
    const toolNames = destination === 'code' ? [Constants.EXECUTE_CODE] : ['file_search'];
    function claimHarness() {
      const file = makeFile({ tenantId: 'tenant-1' });
      const provisionState = state(
        destination === 'code' ? [file] : [],
        destination === 'vector' ? [file] : [],
      );
      const harness = buildHarness({ contexts: [['agent-a', { provisionState }]] });
      return {
        ...harness,
        file,
        provisionState,
        upload: destination === 'code' ? harness.provisionToCodeEnv : harness.provisionToVectorDB,
        persist: destination === 'code' ? harness.updateCodeEnvRef : harness.addEmbeddedEntity,
      };
    }

    it('rejects an unauthenticated provisioning principal before acquiring storage', async () => {
      const harness = claimHarness();
      const provisionFiles = createProvisionFilesCallback({
        req: {} as ServerRequest,
        fileStorage: harness.fileStorage,
        agentToolContexts: harness.agentToolContexts,
        provisionToCodeEnv: harness.provisionToCodeEnv as never,
        provisionToVectorDB: harness.provisionToVectorDB as never,
        updateFile: harness.updateFile,
        updateCodeEnvRef: harness.updateCodeEnvRef,
        addEmbeddedEntity: harness.addEmbeddedEntity,
      });
      await expect(provisionFiles(toolNames, 'agent-a')).rejects.toThrow(
        'File provisioning requires an authenticated user',
      );
      expect(harness.fileStorage.acquireFileProvision).not.toHaveBeenCalled();
      expect(harness.upload).not.toHaveBeenCalled();
    });

    it('does not read credentials or upload when the durable claim is denied', async () => {
      const harness = claimHarness();
      const readKey = jest.fn();
      harness.upload.mockImplementation(readKey);
      harness.fileStorage.acquireFileProvision.mockResolvedValueOnce(false);

      await expect(harness.provisionFiles(toolNames, 'agent-a')).rejects.toThrow(
        'Failed to provision',
      );

      expect(harness.fileStorage.acquireFileProvision).toHaveBeenCalledTimes(1);
      expect(readKey).not.toHaveBeenCalled();
      expect(harness.provisionToCodeEnv).not.toHaveBeenCalled();
      expect(harness.provisionToVectorDB).not.toHaveBeenCalled();
      expect(harness.persist).not.toHaveBeenCalled();
      expect(harness.fileStorage.releaseFileProvision).not.toHaveBeenCalled();
      expect([
        ...harness.provisionState.codeEnvFiles,
        ...harness.provisionState.vectorDBFiles,
      ]).toEqual([harness.file]);
    });

    it('holds the claim through paused upload and pointer persistence, then releases it', async () => {
      const harness = claimHarness();
      let finishUpload!: () => void;
      let finishWrite!: () => void;
      const uploadGate = new Promise<void>((resolve) => {
        finishUpload = resolve;
      });
      const writeGate = new Promise<void>((resolve) => {
        finishWrite = resolve;
      });
      const paused = async <T>(execute: () => Promise<T>): Promise<T> => {
        expect(harness.fileStorage.acquireFileProvision).toHaveBeenCalledTimes(1);
        await uploadGate;
        return execute();
      };
      if (destination === 'code') wrapUpload(harness.provisionToCodeEnv, paused);
      else wrapUpload(harness.provisionToVectorDB, paused);
      harness.persist.mockImplementation(async () => {
        await writeGate;
        return {};
      });
      const pending = harness.provisionFiles(toolNames, 'agent-a');
      await new Promise((resolve) => setImmediate(resolve));
      expect(harness.upload).toHaveBeenCalledTimes(1);
      expect(harness.persist).not.toHaveBeenCalled();
      expect(harness.fileStorage.releaseFileProvision).not.toHaveBeenCalled();
      finishUpload();
      await new Promise((resolve) => setImmediate(resolve));
      expect(harness.persist).toHaveBeenCalledTimes(1);
      expect(harness.fileStorage.releaseFileProvision).not.toHaveBeenCalled();
      finishWrite();
      await pending;
      expect(harness.fileStorage.releaseFileProvision).toHaveBeenCalledTimes(1);
      const [{ search, ...claim }] = harness.fileStorage.acquireFileProvision.mock.calls[0];
      expect(search).toEqual(destination === 'code' ? undefined : { namespace: 'user-1' });
      expect(harness.fileStorage.commitFileProvision).toHaveBeenCalledWith(
        expect.objectContaining({ claim }),
      );
      expect(harness.fileStorage.releaseFileProvision.mock.calls[0]).toEqual([claim]);
      expect(harness.fileStorage.acquireFileProvision).toHaveBeenCalledWith(
        expect.objectContaining({
          file_id: harness.file.file_id,
          tenantId: 'tenant-1',
          token: expect.any(String),
        }),
      );
    });

    it('records a successful remote result before honoring cancellation', async () => {
      const harness = claimHarness();
      const controller = new AbortController();
      const cancelled = async <T>(execute: () => Promise<T>): Promise<T> => {
        const result = await execute();
        controller.abort();
        return result;
      };
      if (destination === 'code') wrapUpload(harness.provisionToCodeEnv, cancelled);
      else wrapUpload(harness.provisionToVectorDB, cancelled);
      await expect(
        harness.provisionFiles(toolNames, 'agent-a', controller.signal),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(harness.fileStorage.commitFileProvision).toHaveBeenCalledTimes(1);
      expect(harness.fileStorage.releaseFileProvision).toHaveBeenCalledTimes(1);
    });

    it('keeps the file queued when the conditional commit returns false', async () => {
      const harness = claimHarness();
      harness.fileStorage.commitFileProvision.mockResolvedValue(false);
      await expect(harness.provisionFiles(toolNames, 'agent-a')).rejects.toThrow(
        'Failed to provision',
      );
      expect(harness.fileStorage.commitFileProvision).toHaveBeenCalledTimes(2);
      expect(harness.fileStorage.releaseFileProvision).not.toHaveBeenCalled();
      expect([
        ...harness.provisionState.codeEnvFiles,
        ...harness.provisionState.vectorDBFiles,
      ]).toEqual([harness.file]);
    });

    it('recovers persistence in a fresh callback without another upload or token', async () => {
      const harness = claimHarness();
      harness.fileStorage.commitFileProvision
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(false);
      await expect(harness.provisionFiles(toolNames, 'agent-a')).rejects.toThrow(
        'Failed to provision',
      );
      const [{ search: _search, ...originalClaim }] =
        harness.fileStorage.acquireFileProvision.mock.calls[0];
      const next = createProvisionFilesCallback({
        req,
        fileStorage: harness.fileStorage,
        agentToolContexts: harness.agentToolContexts,
        provisionToCodeEnv: harness.provisionToCodeEnv as never,
        provisionToVectorDB: harness.provisionToVectorDB as never,
        updateFile: harness.updateFile,
        updateCodeEnvRef: harness.updateCodeEnvRef,
        addEmbeddedEntity: harness.addEmbeddedEntity,
      });
      await next(toolNames, 'agent-a');
      expect(harness.upload).toHaveBeenCalledTimes(1);
      expect(harness.fileStorage.acquireFileProvision).toHaveBeenCalledTimes(1);
      expect(harness.fileStorage.commitFileProvision).toHaveBeenLastCalledWith(
        expect.objectContaining({ claim: originalClaim }),
      );
      expect(harness.fileStorage.releaseFileProvision).toHaveBeenCalledWith(originalClaim);
      expect(harness.provisionState.codeEnvFiles).toEqual([]);
      expect(harness.provisionState.vectorDBFiles).toEqual([]);
    });

    it('retains the claim when a dispatched upload loses its response', async () => {
      const harness = claimHarness();
      harness.upload.mockImplementationOnce(
        async ({ onUploadStart }: { onUploadStart?: (outcome?: 'rejected') => void }) => {
          onUploadStart?.();
          throw new Error('transport response lost');
        },
      );
      await expect(harness.provisionFiles(toolNames, 'agent-a')).rejects.toThrow(
        'Failed to provision',
      );
      expect(harness.fileStorage.releaseFileProvision).not.toHaveBeenCalled();
      const [unknownClaim] = harness.fileStorage.acquireFileProvision.mock.calls[0];
      if (destination === 'code') {
        /* Each Code API upload opens its own session, so the next call uploads again beside
         * the unknown attempt instead of waiting on it, and that attempt's claim stays stored. */
        await expect(harness.provisionFiles(toolNames, 'agent-a')).resolves.toHaveLength(1);
        expect(harness.upload).toHaveBeenCalledTimes(2);
        expect(harness.fileStorage.acquireFileProvision).toHaveBeenCalledTimes(2);
        expect(harness.fileStorage.releaseFileProvision).toHaveBeenCalledTimes(1);
        expect(harness.fileStorage.releaseFileProvision).not.toHaveBeenCalledWith(unknownClaim);
        return;
      }
      await expect(harness.provisionFiles(toolNames, 'agent-a')).rejects.toThrow(
        'Failed to provision',
      );
      expect(harness.upload).toHaveBeenCalledTimes(1);
      expect(harness.fileStorage.acquireFileProvision).toHaveBeenCalledTimes(1);
      expect(harness.fileStorage.commitFileProvision).not.toHaveBeenCalled();
    });

    it('releases a dispatched claim after a definitive access rejection', async () => {
      const harness = claimHarness();
      harness.upload.mockImplementationOnce(
        async ({ onUploadStart }: { onUploadStart?: (outcome?: 'rejected') => void }) => {
          onUploadStart?.();
          throw Object.assign(new Error('denied'), { response: { status: 403 } });
        },
      );
      await expect(harness.provisionFiles(toolNames, 'agent-a')).rejects.toThrow(
        'Failed to provision',
      );
      expect(harness.fileStorage.releaseFileProvision).toHaveBeenCalledTimes(1);
      await harness.provisionFiles(toolNames, 'agent-a');
      expect(harness.upload).toHaveBeenCalledTimes(2);
      expect(harness.fileStorage.releaseFileProvision).toHaveBeenCalledTimes(2);
    });

    it('releases the claim on an upload failure and retains the queue', async () => {
      const harness = claimHarness();
      harness.upload.mockRejectedValueOnce(new Error('upload unavailable'));
      await expect(harness.provisionFiles(toolNames, 'agent-a')).rejects.toThrow(
        'Failed to provision',
      );
      expect(harness.fileStorage.releaseFileProvision).toHaveBeenCalledTimes(1);
      expect(harness.persist).not.toHaveBeenCalled();
      expect([
        ...harness.provisionState.codeEnvFiles,
        ...harness.provisionState.vectorDBFiles,
      ]).toEqual([harness.file]);
      await harness.provisionFiles(toolNames, 'agent-a');
      expect(harness.fileStorage.acquireFileProvision).toHaveBeenCalledTimes(2);
      expect(harness.fileStorage.releaseFileProvision).toHaveBeenCalledTimes(2);
    });

    it.each(['reject', 'null'] as const)(
      'retries a %s pointer write and keeps the file queued on failure',
      async (failure) => {
        const harness = claimHarness();
        if (failure === 'null') harness.persist.mockResolvedValue(null);
        else harness.persist.mockRejectedValue(new Error('database unavailable'));
        await expect(harness.provisionFiles(toolNames, 'agent-a')).rejects.toThrow(
          'Failed to provision',
        );
        expect(harness.persist).toHaveBeenCalledTimes(2);
        expect(harness.fileStorage.releaseFileProvision).not.toHaveBeenCalled();
        expect([
          ...harness.provisionState.codeEnvFiles,
          ...harness.provisionState.vectorDBFiles,
        ]).toEqual([harness.file]);
        expect(harness.file.embedded).toBe(false);
        harness.persist.mockResolvedValue(undefined);
        await harness.provisionFiles(toolNames, 'agent-a');
        expect(harness.upload).toHaveBeenCalledTimes(1);
        expect(harness.fileStorage.releaseFileProvision).toHaveBeenCalledTimes(1);
        expect([
          ...harness.provisionState.codeEnvFiles,
          ...harness.provisionState.vectorDBFiles,
        ]).toEqual([]);
      },
    );
  });

  it.each(['a', 'b'])(
    'keeps distinct queued files reachable at their advertised paths when %s runs first',
    async (firstAgentId) => {
      const agents = ['a', 'b'].map((id) => {
        const dynamicToolContextMap: Record<string, unknown> = {};
        return {
          id,
          provisionState: state([makeFile({ file_id: id, context: FileContext.agents })], [], [id]),
          fileConsumers: { executeCode: true, fileSearch: false },
          dynamicToolContextMap,
        };
      });
      for (const agent of agents) prepareQueuedCodeFileContext(agent, agents, req.user?.id);
      const names = agents.map((agent) => agent.provisionState.codeEnvDestinations?.get(agent.id));
      expect(new Set(names).size).toBe(2);
      for (const [index, agent] of agents.entries()) {
        const paths = String(agent.dynamicToolContextMap.queued_code_files)
          .split('\n')
          .filter((line) => line.includes('/mnt/data/'));
        expect(paths).toHaveLength(1);
        expect(paths[0]).toContain(`/mnt/data/${names[index]}`);
      }

      const { provisionFiles, provisionToCodeEnv } = buildHarness({
        contexts: agents.map((agent) => [agent.id, agent]),
      });
      await provisionFiles([Constants.EXECUTE_CODE], firstAgentId);
      await provisionFiles([Constants.EXECUTE_CODE], firstAgentId === 'a' ? 'b' : 'a');
      for (const [args] of provisionToCodeEnv.mock.calls) {
        const agent = agents.find((candidate) => candidate.id === args.file.file_id);
        expect(args.sandboxFilename).toBe(agent?.provisionState.codeEnvDestinations?.get(agent.id));
      }
    },
  );

  it.each(
    [
      ['data.csv', 'data.csv'],
      ['data', 'data/input.csv'],
      ['data/input.csv', 'data'],
    ].flatMap(([liveName, uploadName]) =>
      ['parent', 'child'].flatMap((firstAgentId) =>
        [false, true].flatMap((retry) =>
          [false, true].map((parentProvisioned) => ({
            firstAgentId,
            liveName,
            uploadName,
            retry,
            parentProvisioned,
          })),
        ),
      ),
    ),
  )(
    'keeps $firstAgentId-first mounts ($liveName) and uploads ($uploadName), retry=$retry, parentProvisioned=$parentProvisioned',
    async ({ firstAgentId, liveName, uploadName, retry, parentProvisioned }) => {
      const shared = makeFile({ file_id: 'shared', filename: uploadName });
      const parent: CodeFileAgent = {
        id: 'parent',
        fileConsumers: { executeCode: true, fileSearch: false },
        provisionState: state([{ ...shared }], []),
      };
      prepareQueuedCodeFileContext(parent, [parent], req.user?.id);
      const parentPath = parent.provisionState?.codeEnvDestinations?.get(shared.file_id);
      const live = makeFile({
        file_id: 'setup',
        filename: liveName,
        context: FileContext.agents,
        metadata: {
          codeEnvRefs: {
            default: {
              kind: 'agent',
              id: 'child',
              storage_session_id: 'setup-store',
              file_id: 'setup-remote',
              sandboxFilename: liveName,
            },
          },
        },
      });
      const child: CodeFileAgent = {
        id: 'child',
        fileConsumers: { executeCode: true, fileSearch: false },
        provisionState: state([{ ...shared }], [], [live.file_id]),
        tool_resources: { execute_code: { files: [live] } },
      };
      const { provisionFiles, provisionToCodeEnv, agentToolContexts } = buildHarness({
        contexts: [[parent.id, parent]],
      });
      const provisioned = new Map<string, Awaited<ReturnType<typeof provisionFiles>>>();
      if (parentProvisioned) {
        provisioned.set(parent.id, await provisionFiles([Constants.EXECUTE_CODE], parent.id));
        expect(child.provisionState?.codeEnvFiles[0].metadata?.codeEnvRefs).toBeUndefined();
      }
      agentToolContexts.set(child.id, child);
      prepareQueuedCodeFileContext(child, [parent, child], req.user?.id, true);
      const childPath = child.provisionState?.codeEnvDestinations?.get(shared.file_id);
      expect(childPath).toBeDefined();
      expect(childPath).not.toBe(parentPath);
      expect(child.dynamicToolContextMap?.queued_code_files).toContain(`/mnt/data/${childPath}`);

      if (retry) provisionToCodeEnv.mockRejectedValueOnce(new Error('Transient upload failure'));
      const order = parentProvisioned
        ? [child.id]
        : [firstAgentId, firstAgentId === parent.id ? child.id : parent.id];
      for (const id of order) {
        if (retry && id === order[0]) {
          await expect(provisionFiles([Constants.EXECUTE_CODE], id)).rejects.toThrow(
            'Failed to provision',
          );
          continue;
        }
        provisioned.set(id, await provisionFiles([Constants.EXECUTE_CODE], id));
      }
      if (retry) {
        provisioned.set(order[0], await provisionFiles([Constants.EXECUTE_CODE], order[0]));
      }
      expect(provisioned.get(parent.id)?.[0].name).toBe(parentPath);
      expect(provisioned.get(child.id)?.[0].name).toBe(childPath);
      expect(provisionToCodeEnv).toHaveBeenCalledTimes(retry ? 3 : 2);
      const merged = mergeCodeFilesIntoContext(
        {
          session_id: 'setup-store',
          files: [
            {
              id: 'setup-remote',
              name: liveName,
              storage_session_id: 'setup-store',
              kind: 'agent',
              resource_id: child.id,
            },
          ],
        },
        provisioned.get(child.id),
      );
      expect(merged?.files.map((entry) => entry.name)).toEqual([liveName, childPath]);
    },
  );

  it('locates queued files in the programmatic data directory for an attached workspace', () => {
    const agent: CodeFileAgent = {
      id: 'agent-a',
      provisionState: state([makeFile()], []),
      fileConsumers: { executeCode: true, fileSearch: false },
      codeExecutionContext: {
        baseUrl: 'https://code.example',
        codeSessionKey: 'attached',
        executionProfile: 'stateful',
        statefulSessions: true,
        environmentType: 'attached',
        codeWorkspace: {
          environmentId: 'personal-machine',
          workspaceId: 'project',
          operations: ['read_file'],
        },
      },
    };
    prepareQueuedCodeFileContext(agent, [agent], req.user?.id);

    expect(agent.dynamicToolContextMap?.queued_code_files).toContain(
      '$LIBRECHAT_CODE_DATA_DIR/data.csv',
    );
    expect(agent.dynamicToolContextMap?.queued_code_files).toContain('programmatic Bash');
    expect(agent.dynamicToolContextMap?.queued_code_files).not.toContain('/mnt/data/');
  });

  it('uploads colliding and converted files at the paths advertised before inference', async () => {
    const files = [
      makeFile({ file_id: 'first', filename: 'my dir/data.csv', text: 'preview' }),
      makeFile({ file_id: 'second', filename: 'data.csv' }),
      makeFile({ file_id: 'image', filename: 'photo.webp', type: 'image/png' }),
    ];
    const agent = {
      id: 'agent-a',
      provisionState: state(files, []),
      fileConsumers: { executeCode: true, fileSearch: false },
      dynamicToolContextMap: {},
    };
    prepareQueuedCodeFileContext(agent, [agent], req.user?.id);
    const advertised = new Map(agent.provisionState.codeEnvDestinations);
    const { provisionFiles, provisionToCodeEnv } = buildHarness({
      contexts: [[agent.id, agent]],
    });
    expect(provisionToCodeEnv).not.toHaveBeenCalled();
    expect(new Set(advertised.values()).size).toBe(3);
    expect(advertised.get('image')).toBe('photo.png');

    await provisionFiles([Constants.EXECUTE_CODE], agent.id);

    for (const [args] of provisionToCodeEnv.mock.calls) {
      expect(args.sandboxFilename).toBe(advertised.get(args.file.file_id));
    }
    expect(agent.provisionState.codeEnvFiles).toEqual([]);
  });

  it("provisions a per-call routed child into its own execution's context", async () => {
    const shared = { provisionState: state([makeFile({ file_id: 'shared-route' })], []) };
    const routed = { provisionState: state([makeFile({ file_id: 'routed-route' })], []) };
    const routing = createSubagentCodeRouting<ProvisionToolContext>({});
    routing.attach(new Map(), {
      agentId: 'agent-a',
      context: { executionId: 'run-routed' },
      placement: {
        agent: { id: 'agent-a' },
        target: {
          environmentId: 'machine',
          workspaceId: 'workspace',
          context: {
            baseUrl: 'https://bridge.example',
            codeSessionKey: 'machine',
            executionProfile: 'stateful',
            statefulSessions: true,
            environmentId: 'machine',
          },
        },
      },
      codeExecutionContext: { environmentId: 'machine' },
      toolContext: routed,
    });
    const executionContext = {
      rootRunId: 'root',
      hookSessionId: 'hooks',
      depth: 1,
      ancestry: [
        {
          subagentRunId: 'run-routed',
          subagentType: 'agent-a',
          subagentKind: 'agent' as const,
          subagentAgentId: 'agent-a',
          parentRunId: 'root',
        },
      ],
    };
    const { provisionFiles, provisionToCodeEnv } = buildHarness({
      contexts: [['agent-a', shared]],
      resolveExecutionContext: routing.getToolContext,
    });

    await provisionFiles([Constants.EXECUTE_CODE], 'agent-a', undefined, executionContext);
    await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');

    expect(
      provisionToCodeEnv.mock.calls.map(([args]) => (args as { file: TFile }).file.file_id),
    ).toEqual(['routed-route', 'shared-route']);
  });

  it('scopes only the agent own resource files to its identity', async () => {
    /* A user can attach another agent's setup file to this conversation. Uploading it under
     * this agent would place it in a namespace this agent's other users share, so the
     * upload identity comes from membership in this agent's resources. */
    const own = makeFile({ file_id: 'own-file', context: FileContext.agents });
    const foreign = makeFile({ file_id: 'foreign-file', context: FileContext.agents });
    const { provisionFiles, provisionToCodeEnv } = buildHarness({
      contexts: [['agent-a', { provisionState: state([own, foreign], [], ['own-file']) }]],
    });

    await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');

    const byFile = new Map(
      provisionToCodeEnv.mock.calls.map(([args]) => [
        (args as { file: TFile }).file.file_id,
        (args as { entity_id?: string }).entity_id,
      ]),
    );
    expect(byFile.get('own-file')).toBe('agent-a');
    expect(byFile.get('foreign-file')).toBeUndefined();
  });

  it('provisions once for the request when two agents queue the same file', async () => {
    const shared = makeFile();
    const contexts: Array<[string, ProvisionToolContext]> = [
      ['agent-a', { provisionState: state([{ ...shared }], []) }],
      ['agent-b', { provisionState: state([{ ...shared }], []) }],
    ];
    const { provisionFiles, provisionToCodeEnv, agentToolContexts } = buildHarness({ contexts });

    await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    await provisionFiles([Constants.EXECUTE_CODE], 'agent-b');

    expect(provisionToCodeEnv).toHaveBeenCalledTimes(1);
    for (const agentId of ['agent-a', 'agent-b']) {
      const ctx = agentToolContexts.get(agentId);
      const files = (ctx?.tool_resources as Record<string, { files?: TFile[] }>)[
        EToolResources.execute_code
      ]?.files;
      expect(files?.[0]?.metadata).toMatchObject({
        codeEnvRefs: { default: { file_id: 'remote-1' } },
      });
      expect(ctx?.provisionState?.codeEnvFiles).toHaveLength(0);
    }
  });

  it('gives shared files consistent names across agents with private collisions', async () => {
    const shared = makeFile({ file_id: 'shared' });
    const own = makeFile({ file_id: 'own' });
    const { provisionFiles, provisionToCodeEnv } = buildHarness({
      contexts: [
        ['agent-a', { provisionState: state([own, { ...shared }], [], ['own']) }],
        ['agent-b', { provisionState: state([{ ...shared }], []) }],
      ],
    });

    await Promise.all([
      provisionFiles([Constants.EXECUTE_CODE], 'agent-a'),
      provisionFiles([Constants.EXECUTE_CODE], 'agent-b'),
    ]);

    const calls = provisionToCodeEnv.mock.calls.map(([args]) => args);
    expect(calls.filter(({ file }) => file.file_id === 'shared')).toHaveLength(1);
    const sharedUpload = calls.find(({ file }) => file.file_id === 'shared');
    const ownUpload = calls.find(({ file }) => file.file_id === 'own');
    if (!sharedUpload || !ownUpload) throw new Error('Expected both upload destinations');
    expect(sharedUpload.sandboxFilename).toBe('data.csv');
    expect(ownUpload.sandboxFilename).not.toBe('data.csv');
  });

  it('recovers a cleared reference under its saved route name', async () => {
    const pending = state([makeFile()], []);
    pending.codeEnvRecoveryNames = new Map([
      ['file-1', { name: 'saved-alias.csv', isTargetScope: true }],
    ]);
    const { provisionFiles, provisionToCodeEnv } = buildHarness({
      contexts: [['agent-a', { provisionState: pending }]],
    });

    const files = await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');

    expect(provisionToCodeEnv).toHaveBeenCalledWith(
      expect.objectContaining({ sandboxFilename: 'saved-alias.csv' }),
    );
    expect(files?.[0].name).toBe('saved-alias.csv');
  });

  it.each(['agent-a', 'agent-b'])(
    'shares recovery around live private paths when %s runs first',
    async (first) => {
      const shared = makeFile({ file_id: 'shared' });
      const own = makeFile({
        file_id: 'own',
        metadata: {
          codeEnvRef: {
            kind: 'agent',
            id: 'agent-a',
            storage_session_id: 'live',
            file_id: 'own-remote',
            sandboxFilename: 'data.csv',
          },
        },
      });
      const { provisionFiles, provisionToCodeEnv } = buildHarness({
        contexts: [
          [
            'agent-a',
            {
              provisionState: state([{ ...shared }], [], ['own']),
              tool_resources: { execute_code: { files: [own] } },
            },
          ],
          ['agent-b', { provisionState: state([{ ...shared }], []) }],
        ],
      });
      const a = await provisionFiles([Constants.EXECUTE_CODE], first);
      const b = await provisionFiles(
        [Constants.EXECUTE_CODE],
        first === 'agent-a' ? 'agent-b' : 'agent-a',
      );
      expect(provisionToCodeEnv).toHaveBeenCalledTimes(1);
      expect(a[0].name).toBe(b[0].name);
      expect(a[0].name).not.toBe('data.csv');
    },
  );

  it('drops superseded saved paths before assigning recovery aliases', async () => {
    const older = makeFile({ file_id: 'older', createdAt: '2026-01-01' });
    const newer = makeFile({ file_id: 'newer', createdAt: '2026-02-01' });
    const pending = state([older, newer], []);
    pending.codeEnvRecoveryNames = new Map([
      ['older', { name: 'data.csv', isTargetScope: true }],
      ['newer', { name: 'data.csv', isTargetScope: true }],
    ]);
    const { provisionFiles, provisionToCodeEnv } = buildHarness({
      contexts: [['agent-a', { provisionState: pending }]],
    });
    const files = await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    expect(provisionToCodeEnv).toHaveBeenCalledTimes(1);
    expect(provisionToCodeEnv).toHaveBeenCalledWith(
      expect.objectContaining({ file: newer, sandboxFilename: 'data.csv' }),
    );
    expect(files).toHaveLength(1);
    expect(pending.codeEnvFiles).toHaveLength(0);
  });

  it('does not recover old content already superseded by a live saved path', async () => {
    const older = makeFile({ file_id: 'older', createdAt: '2026-01-01' });
    const newer = makeFile({
      file_id: 'newer',
      createdAt: '2026-02-01',
      metadata: {
        codeEnvRef: {
          kind: 'user',
          id: 'user-1',
          storage_session_id: 'live',
          file_id: 'new-remote',
          sandboxFilename: 'data.csv',
        },
      },
    });
    const pending = state([older], []);
    pending.codeEnvRecoveryNames = new Map([['older', { name: 'data.csv', isTargetScope: true }]]);
    const { provisionFiles, provisionToCodeEnv } = buildHarness({
      contexts: [
        [
          'agent-a',
          { provisionState: pending, tool_resources: { execute_code: { files: [newer] } } },
        ],
      ],
    });
    await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    expect(provisionToCodeEnv).not.toHaveBeenCalled();
    expect(pending.codeEnvFiles).toHaveLength(0);
  });

  it('keeps recoverable prefix conflicts as separate inputs', async () => {
    const pending = state([makeFile({ file_id: 'parent' }), makeFile({ file_id: 'child' })], []);
    pending.codeEnvRecoveryNames = new Map([
      ['parent', { name: 'reports', isTargetScope: true }],
      ['child', { name: 'reports/data.csv', isTargetScope: true }],
    ]);
    const { provisionFiles, provisionToCodeEnv } = buildHarness({
      contexts: [['agent-a', { provisionState: pending }]],
    });
    const result = await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    expect(provisionToCodeEnv).toHaveBeenCalledTimes(2);
    expect(result).toHaveLength(2);
    expect(new Set(result.map((f) => f.name)).size).toBe(2);
  });

  it.each([false, true])(
    'aliases foreign-scope names instead of suppressing inputs (cleared=%s)',
    async (cleared) => {
      const foreign = makeFile({
        file_id: 'foreign',
        metadata: {
          codeEnvRef: {
            kind: 'agent',
            id: 'another-agent',
            storage_session_id: 'foreign-session',
            file_id: 'foreign-remote',
            sandboxFilename: 'data.csv',
          },
        },
      });
      const own = makeFile({ file_id: 'own' });
      const pending = state([foreign, own], []);
      pending.codeEnvRecoveryNames = new Map([['own', { name: 'data.csv', isTargetScope: true }]]);
      if (cleared) {
        foreign.metadata = {};
        pending.codeEnvRecoveryNames.set('foreign', { name: 'data.csv', isTargetScope: false });
      }
      const { provisionFiles, provisionToCodeEnv } = buildHarness({
        contexts: [['agent-a', { provisionState: pending }]],
      });
      const result = await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
      expect(provisionToCodeEnv).toHaveBeenCalledTimes(2);
      expect(new Set(result.map((f) => f.name)).size).toBe(2);
    },
  );

  it('uses route-wide ownership priority for confirmed recovery duplicates', async () => {
    const privateFile = makeFile({ file_id: 'private', createdAt: '2026-02-01' });
    const shared = makeFile({ file_id: 'shared', createdAt: '2026-01-01' });
    const a = state([{ ...privateFile }, { ...shared }], [], ['private']);
    const b = state([{ ...privateFile }, { ...shared }], []);
    for (const pending of [a, b])
      pending.codeEnvRecoveryNames = new Map([
        ['private', { name: 'data.csv', isTargetScope: true }],
        ['shared', { name: 'data.csv', isTargetScope: true }],
      ]);
    const { provisionFiles, provisionToCodeEnv } = buildHarness({
      contexts: [
        ['agent-a', { provisionState: a }],
        ['agent-b', { provisionState: b }],
      ],
    });
    await Promise.all([
      provisionFiles([Constants.EXECUTE_CODE], 'agent-a'),
      provisionFiles([Constants.EXECUTE_CODE], 'agent-b'),
    ]);
    expect(provisionToCodeEnv).toHaveBeenCalledTimes(1);
    expect(provisionToCodeEnv).toHaveBeenCalledWith(
      expect.objectContaining({ file: expect.objectContaining({ file_id: 'shared' }) }),
    );
  });

  it('returns the provisioned refs so the batch can inject them', async () => {
    const { provisionFiles } = buildHarness({
      contexts: [['agent-a', { provisionState: state([makeFile()], []) }]],
    });

    const provisioned = await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');

    expect(provisioned).toEqual([
      {
        id: 'remote-1',
        resource_id: 'u1',
        storage_session_id: 'sess-1',
        name: 'data.csv',
        kind: 'user',
      },
    ]);
  });

  it('keeps lazily provisioned refs for a code call after a read_file batch', async () => {
    /* A skill reference read is answered on the host and never reaches the sandbox, so a
     * read_file batch must not take the handoff from the bash call that follows it. */
    const { provisionFiles } = buildHarness({
      contexts: [['agent-a', { provisionState: state([makeFile()], []) }]],
    });
    const expected = [expect.objectContaining({ id: 'remote-1', name: 'data.csv' })];

    expect(await provisionFiles([Constants.READ_FILE], 'agent-a')).toEqual(expected);
    expect(await provisionFiles([Constants.BASH_TOOL], 'agent-a')).toEqual(expected);
    expect(await provisionFiles([Constants.BASH_TOOL], 'agent-a')).toEqual([]);
  });

  it('reports the name the sandbox stored, not the record name', async () => {
    /* A converted image is uploaded under a corrected extension, so telling the model the
     * record's name points it at a path the sandbox does not have. */
    const converted = makeFile({ file_id: 'converted', filename: 'photo.png', type: 'image/webp' });
    const { provisionFiles } = buildHarness({
      contexts: [['agent-a', { provisionState: state([converted], []) }]],
      codeImpl: jest.fn(async ({ file }: { file: TFile }) => ({
        referenceSet: {
          codeEnvRef: { kind: 'user', id: 'u1', storage_session_id: 'sess-1', file_id: 'remote-1' },
          codeEnvRefs: {
            default: {
              kind: 'user',
              id: 'u1',
              storage_session_id: 'sess-1',
              file_id: 'remote-1',
            },
          },
        },
        refUpdate: {
          file_id: file.file_id,
          routeKey: 'default',
          ref: { kind: 'user', id: 'u1', storage_session_id: 'sess-1', file_id: 'remote-1' },
        },
        sandboxFilename: 'photo.webp',
      })),
    });

    const provisioned = await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');

    expect(provisioned.map((entry) => entry.name)).toEqual(['photo.webp']);
  });

  it('assigns deterministic unique names before lazy uploads', async () => {
    const first = makeFile({ file_id: 'first', filename: 'data.csv' });
    const second = makeFile({ file_id: 'second', filename: 'data.csv', bytes: 20 });
    const { provisionFiles, provisionToCodeEnv } = buildHarness({
      contexts: [['agent-a', { provisionState: state([first, second], []) }]],
    });

    const provisioned = await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    const uploadedNames = provisionToCodeEnv.mock.calls.map(
      ([args]) => (args as { sandboxFilename: string }).sandboxFilename,
    );

    expect(new Set(uploadedNames).size).toBe(2);
    expect(new Set(provisioned.map((file) => file.name))).toEqual(new Set(uploadedNames));
  });

  it('reserves names already present in the code session', async () => {
    const existing = makeFile({ file_id: 'existing', filename: 'data.csv' });
    const queued = makeFile({ file_id: 'queued', filename: 'data.csv' });
    const { provisionFiles, provisionToCodeEnv } = buildHarness({
      contexts: [
        [
          'agent-a',
          {
            provisionState: state([queued], []),
            tool_resources: { execute_code: { files: [existing] } },
          },
        ],
      ],
    });

    await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');

    expect(provisionToCodeEnv).toHaveBeenCalledWith(
      expect.objectContaining({ sandboxFilename: expect.not.stringMatching(/^data\.csv$/) }),
    );
  });

  it('reserves a stored alias when adding a file on a later turn', async () => {
    const existing = makeFile({
      file_id: 'existing',
      filename: 'data.csv',
      metadata: {
        codeEnvRef: {
          kind: 'user',
          id: 'u1',
          storage_session_id: 's1',
          file_id: 'r1',
          sandboxFilename: 'data-alias.csv',
        },
      },
    });
    const queued = makeFile({ file_id: 'queued', filename: 'data-alias.csv' });
    const { provisionFiles, provisionToCodeEnv } = buildHarness({
      contexts: [
        [
          'agent-a',
          {
            provisionState: state([queued], []),
            tool_resources: { execute_code: { files: [existing] } },
          },
        ],
      ],
    });
    await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    expect(provisionToCodeEnv).toHaveBeenCalledWith(
      expect.objectContaining({ sandboxFilename: expect.not.stringMatching(/^data-alias\.csv$/) }),
    );
  });

  it('arbitrates upload names after multipart path normalization', async () => {
    const first = makeFile({ file_id: 'first', filename: 'my dir/data.csv' });
    const second = makeFile({ file_id: 'second', filename: 'data.csv' });
    const { provisionFiles, provisionToCodeEnv } = buildHarness({
      contexts: [['agent-a', { provisionState: state([first, second], []) }]],
    });
    await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    const names = provisionToCodeEnv.mock.calls.map(
      ([args]) => (args as { sandboxFilename: string }).sandboxFilename,
    );
    expect(names[0]).toBe('data.csv');
    expect(names[1]).not.toBe('data.csv');
  });

  it('returns the refs to every agent sharing one upload', async () => {
    const shared = makeFile();
    const { provisionFiles } = buildHarness({
      contexts: [
        ['agent-a', { provisionState: state([{ ...shared }], []) }],
        ['agent-b', { provisionState: state([{ ...shared }], []) }],
      ],
    });

    const first = await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    const second = await provisionFiles([Constants.EXECUTE_CODE], 'agent-b');

    expect(first).toHaveLength(1);
    expect(second).toEqual(first);
  });

  it('persists the shared provisioning result once', async () => {
    const shared = makeFile();
    const { provisionFiles, updateCodeEnvRef } = buildHarness({
      contexts: [
        ['agent-a', { provisionState: state([{ ...shared }], []) }],
        ['agent-b', { provisionState: state([{ ...shared }], []) }],
      ],
    });

    await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    await provisionFiles([Constants.EXECUTE_CODE], 'agent-b');

    expect(updateCodeEnvRef).toHaveBeenCalledTimes(1);
  });

  it('holds every waiter until the shared reference is persisted', async () => {
    let releaseWrite: () => void = () => undefined;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const shared = makeFile();
    const harness = buildHarness({
      contexts: [
        ['agent-a', { provisionState: state([{ ...shared }], []) }],
        ['agent-b', { provisionState: state([{ ...shared }], []) }],
      ],
    });
    const events: string[] = [];
    harness.updateCodeEnvRef.mockImplementation(async () => {
      await writeGate;
      events.push('write');
      return {};
    });

    const waiterA = harness
      .provisionFiles([Constants.EXECUTE_CODE], 'agent-a')
      .then(() => events.push('a'));
    const waiterB = harness
      .provisionFiles([Constants.EXECUTE_CODE], 'agent-b')
      .then(() => events.push('b'));

    /* Drains every pending microtask, so anything that could return without the write
     * already has by the time this resolves. */
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toEqual([]);

    releaseWrite();
    await Promise.all([waiterA, waiterB]);

    expect(events[0]).toBe('write');
    expect(events).toHaveLength(3);
    expect(harness.updateCodeEnvRef).toHaveBeenCalledTimes(1);
  });

  it('refuses the code call when the reference cannot be persisted', async () => {
    const harness = buildHarness({
      contexts: [['agent-a', { provisionState: state([makeFile()], []) }]],
    });
    harness.updateCodeEnvRef.mockRejectedValue(new Error('mongo down'));

    await expect(harness.provisionFiles([Constants.EXECUTE_CODE], 'agent-a')).rejects.toThrow(
      /aborting tool execution rather than running without them/,
    );
    expect(harness.updateCodeEnvRef).toHaveBeenCalledTimes(2);
  });

  it('uploads separately when the agents resolve different code deployments', async () => {
    const shared = makeFile();
    const { provisionFiles, provisionToCodeEnv } = buildHarness({
      contexts: [
        ['agent-a', { provisionState: state([{ ...shared }], []) }],
        [
          'agent-b',
          {
            provisionState: state([{ ...shared }], []),
            codeExecutionContext: { executionProfile: 'stateful', executionRouteKey: 'stateful:x' },
          },
        ],
      ],
    });

    await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    await provisionFiles([Constants.EXECUTE_CODE], 'agent-b');

    expect(provisionToCodeEnv).toHaveBeenCalledTimes(2);
  });

  it('does not start provisioning after the run is cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const { provisionFiles, provisionToCodeEnv } = buildHarness({
      contexts: [['agent-a', { provisionState: state([makeFile()], []) }]],
    });

    await expect(
      provisionFiles([Constants.EXECUTE_CODE], 'agent-a', controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(provisionToCodeEnv).not.toHaveBeenCalled();
  });

  it('preserves cancellation raised during code provisioning and skips search work', async () => {
    const controller = new AbortController();
    const codeImpl = jest.fn(async () => {
      controller.abort();
      controller.signal.throwIfAborted();
    });
    const vectorImpl = jest.fn();
    const { provisionFiles } = buildHarness({
      contexts: [
        ['agent-a', { provisionState: state([makeFile()], [makeFile({ file_id: 'search-1' })]) }],
      ],
      codeImpl,
      vectorImpl,
    });

    await expect(
      provisionFiles([Constants.EXECUTE_CODE, 'file_search'], 'agent-a', controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(vectorImpl).not.toHaveBeenCalled();
  });

  it('preserves cancellation raised during vector provisioning', async () => {
    const controller = new AbortController();
    const vectorImpl = jest.fn(async () => {
      controller.abort();
      controller.signal.throwIfAborted();
    });
    const { provisionFiles } = buildHarness({
      contexts: [['agent-a', { provisionState: state([], [makeFile()]) }]],
      vectorImpl,
    });

    await expect(
      provisionFiles(['file_search'], 'agent-a', controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('preserves a homogeneous Code API rate-limit failure from lazy provisioning', async () => {
    const rateLimit = Object.assign(new Error('rate limited'), {
      name: 'CodeApiRateLimitError',
      code: 'CODE_API_RATE_LIMITED',
      status: 429,
      statusCode: 429,
      retryAfterMs: 30_000,
    });
    const { provisionFiles } = buildHarness({
      contexts: [['agent-a', { provisionState: state([makeFile()], []) }]],
      codeImpl: jest.fn().mockRejectedValue(rateLimit),
    });

    await expect(provisionFiles([Constants.EXECUTE_CODE], 'agent-a')).rejects.toMatchObject({
      code: 'CODE_API_RATE_LIMITED',
      status: 429,
      cause: rateLimit,
    });
  });

  it('retains every failure when lazy code provisioning has mixed causes', async () => {
    const first = new Error('storage unavailable');
    const second = new Error('code api unavailable');
    const { provisionFiles } = buildHarness({
      contexts: [
        [
          'agent-a',
          {
            provisionState: state(
              [makeFile({ file_id: 'first' }), makeFile({ file_id: 'second' })],
              [],
            ),
          },
        ],
      ],
      codeImpl: jest.fn().mockRejectedValueOnce(first).mockRejectedValueOnce(second),
    });

    await expect(provisionFiles([Constants.EXECUTE_CODE], 'agent-a')).rejects.toMatchObject({
      cause: first,
      errors: [first, second],
    });
  });

  it('shares embedding work across agents queueing the same search file', async () => {
    const shared = makeFile();
    const { provisionFiles, provisionToVectorDB, addEmbeddedEntity } = buildHarness({
      contexts: [
        ['agent-a', { provisionState: state([], [{ ...shared }]) }],
        ['agent-b', { provisionState: state([], [{ ...shared }]) }],
      ],
    });

    await Promise.all([
      provisionFiles(['file_search'], 'agent-a'),
      provisionFiles(['file_search'], 'agent-b'),
    ]);

    expect(provisionToVectorDB).toHaveBeenCalledTimes(1);
    /* Unscoped vectors land in the requesting user's namespace, so that is what gets
     * recorded. Without it the file reads as unembedded and re-embeds every turn. */
    expect(addEmbeddedEntity).toHaveBeenCalledTimes(1);
    expect(addEmbeddedEntity).toHaveBeenCalledWith({
      file_id: shared.file_id,
      entityId: 'user-1',
    });
  });

  it('retries a failed upload on a later tool call instead of replaying the rejection', async () => {
    let attempts = 0;
    const codeImpl = jest.fn(async ({ file }: { file: TFile }) => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('code api unreachable');
      }
      return {
        referenceSet: {
          codeEnvRefs: {
            default: {
              kind: 'user',
              id: 'u1',
              storage_session_id: 'sess-1',
              file_id: 'remote-1',
            },
          },
        },
        refUpdate: {
          file_id: file.file_id,
          routeKey: 'default',
          ref: { kind: 'user', id: 'u1', storage_session_id: 'sess-1', file_id: 'remote-1' },
        },
      };
    });
    const { provisionFiles, agentToolContexts } = buildHarness({
      contexts: [['agent-a', { provisionState: state([makeFile()], []) }]],
      codeImpl,
    });

    await expect(provisionFiles([Constants.EXECUTE_CODE], 'agent-a')).rejects.toThrow(
      /Failed to provision/,
    );
    expect(agentToolContexts.get('agent-a')?.provisionState?.codeEnvFiles).toHaveLength(1);

    await expect(provisionFiles([Constants.EXECUTE_CODE], 'agent-a')).resolves.toHaveLength(1);
    expect(codeImpl).toHaveBeenCalledTimes(2);
  });

  it('returns earlier successes when the rest of a batch succeeds on retry', async () => {
    const first = makeFile({ file_id: 'first', filename: 'first.csv' });
    const second = makeFile({ file_id: 'second', filename: 'second.csv' });
    let secondAttempts = 0;
    const codeImpl = jest.fn(
      async ({ file, sandboxFilename }: { file: TFile; sandboxFilename: string }) => {
        if (file.file_id === 'second' && secondAttempts++ === 0) {
          throw new Error('temporary failure');
        }
        const remoteId = `remote-${file.file_id}`;
        return {
          referenceSet: {
            codeEnvRefs: {
              default: {
                kind: 'user',
                id: 'u1',
                storage_session_id: 'sess-1',
                file_id: remoteId,
              },
            },
          },
          refUpdate: {
            file_id: file.file_id,
            routeKey: 'default',
            ref: {
              kind: 'user',
              id: 'u1',
              storage_session_id: 'sess-1',
              file_id: remoteId,
            },
          },
          sandboxFilename,
        };
      },
    );
    const { provisionFiles } = buildHarness({
      contexts: [['agent-a', { provisionState: state([first, second], []) }]],
      codeImpl,
    });

    await expect(provisionFiles([Constants.EXECUTE_CODE], 'agent-a')).rejects.toThrow(
      /Failed to provision/,
    );
    const retried = await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');

    expect(retried.map((file) => file.id).sort()).toEqual(['remote-first', 'remote-second']);
    expect(codeImpl.mock.calls.filter(([args]) => args.file.file_id === 'first')).toHaveLength(1);
  });

  it('repairs a retained Project file before search and preserves a failed attempt for retry', async () => {
    const file = makeFile({
      embedded: false,
      source: FileSources.s3,
      metadata: { searchDestination: true },
    });
    const vectorImpl = jest
      .fn()
      .mockRejectedValueOnce(new Error('temporary vector outage'))
      .mockImplementationOnce(async () => ({
        embedded: true,
        fileUpdate: { file_id: file.file_id, embedded: true },
      }));
    const { provisionFiles, agentToolContexts, addEmbeddedEntity } = buildHarness({
      contexts: [
        [
          'agent-a',
          {
            provisionState: state([], [file]),
            tool_resources: {
              [EToolResources.file_search]: { files: [file] },
            },
          },
        ],
      ],
      vectorImpl,
    });
    await expect(provisionFiles(['file_search'], 'agent-a')).rejects.toThrow(
      /aborting tool execution/,
    );
    expect(file.embedded).toBe(false);
    expect(agentToolContexts.get('agent-a')?.provisionState?.vectorDBFiles).toEqual([file]);
    await expect(provisionFiles(['file_search'], 'agent-a')).resolves.toEqual([]);
    expect(vectorImpl).toHaveBeenLastCalledWith(
      expect.objectContaining({ file, entity_id: undefined }),
    );
    expect(addEmbeddedEntity).toHaveBeenCalledWith({ file_id: file.file_id, entityId: 'user-1' });
    expect(file.embedded).toBe(true);
    expect(agentToolContexts.get('agent-a')?.provisionState?.vectorDBFiles).toEqual([]);
  });

  it.each([
    ['the person who added it', 'user-2', 'user-2'],
    ['nobody else when the caller added it', 'user-1', undefined],
  ])('embeds a project file for %s', async (_label, adder, entity_id) => {
    const file = markProjectFile(makeFile({ user: adder }));
    const { provisionFiles, provisionToVectorDB, agentToolContexts, addEmbeddedEntity } =
      buildHarness({ contexts: [['agent-a', { provisionState: state([], [file]) }]] });

    await provisionFiles(['file_search'], 'agent-a');

    expect(provisionToVectorDB).toHaveBeenCalledWith(expect.objectContaining({ entity_id }));
    expect(addEmbeddedEntity).toHaveBeenCalledWith({ file_id: file.file_id, entityId: adder });
    const search = agentToolContexts.get('agent-a')?.tool_resources?.[EToolResources.file_search];
    expect(search).not.toHaveProperty('file_ids');
    expect(search?.files?.map(getProjectFileOwner)).toEqual([adder]);
  });

  it('embeds a file of somebody else for the caller when no project brought it in', async () => {
    const { provisionFiles, provisionToVectorDB } = buildHarness({
      contexts: [['agent-a', { provisionState: state([], [makeFile({ user: 'user-2' })]) }]],
    });
    await provisionFiles(['file_search'], 'agent-a');
    expect(provisionToVectorDB).toHaveBeenCalledWith(
      expect.objectContaining({ entity_id: undefined }),
    );
  });

  it('treats a declined embedding as a failure rather than a result', async () => {
    /* The service resolves with embedded false when the vector store declines the file.
     * That means the vectors are absent just as a throw does, so the file has to stay
     * queued instead of search proceeding without it. */
    const vectorImpl = jest.fn(async () => ({ embedded: false, fileUpdate: null }));
    const { provisionFiles, agentToolContexts } = buildHarness({
      contexts: [['agent-a', { provisionState: state([], [makeFile()]) }]],
      vectorImpl,
    });

    await expect(provisionFiles(['file_search'], 'agent-a')).rejects.toThrow(
      /aborting tool execution rather than searching without them/,
    );
    expect(agentToolContexts.get('agent-a')?.provisionState?.vectorDBFiles).toHaveLength(1);
  });

  it('refuses the search when search provisioning fails', async () => {
    const vectorImpl = jest.fn(async () => {
      throw new Error('rag unreachable');
    });
    const { provisionFiles, agentToolContexts } = buildHarness({
      contexts: [['agent-a', { provisionState: state([], [makeFile()]) }]],
      vectorImpl,
    });

    await expect(provisionFiles(['file_search'], 'agent-a')).rejects.toThrow(
      /aborting tool execution rather than searching without them/,
    );
    expect(agentToolContexts.get('agent-a')?.provisionState?.vectorDBFiles).toHaveLength(1);
  });

  describe('a file the RAG API turned down', () => {
    const good = () => makeFile({ file_id: 'good', filename: 'good.txt' });
    const bad = () => makeFile({ file_id: 'bad', filename: 'bad.txt' });
    const refusal = () => new RagEmbeddingError('RAG_EMBEDDING_REFUSED', { fileRefused: true });
    const embedExcept = (failures: Record<string, () => Error>) =>
      jest.fn(async ({ file }: { file: TFile }) => {
        const failure = failures[file.file_id];
        if (failure) throw failure();
        return { embedded: true, fileUpdate: { file_id: file.file_id, embedded: true } };
      });
    const attempts = (mock: jest.Mock, fileId: string) =>
      mock.mock.calls.filter(([{ file }]) => file.file_id === fileId).length;

    it('searches the other files and names it, without another attempt in the same turn', async () => {
      const vectorImpl = embedExcept({ bad: refusal });
      const context: ProvisionToolContext = { provisionState: state([], [good(), bad()]) };
      const { provisionFiles } = buildHarness({ contexts: [['agent-a', context]], vectorImpl });

      for (let call = 0; call < 2; call++) {
        const files = await provisionFiles(['file_search'], 'agent-a');
        expect(getProvisionedFileNotice(files, 'file_search')).toBe(
          '---\nNote: These files could not be prepared for file search and were not searched: "bad.txt" (file ID: bad). Only the other files were eligible for file search.',
        );
        expect(getProvisionedFileNotice(files, Constants.EXECUTE_CODE)).toBeUndefined();
      }
      expect(attempts(vectorImpl, 'bad')).toBe(1);
      expect(context.tool_resources?.[EToolResources.file_search]?.files).toEqual([
        expect.objectContaining({ file_id: 'good' }),
      ]);
    });

    it('keeps a refused agent file out of both search inputs across overlapping calls', async () => {
      const ids = ['bad', 'good'];
      const context: ProvisionToolContext = {
        provisionState: state([makeFile()], [bad(), { ...good(), filename: 'bad.txt' }], ids),
        tool_resources: { file_search: { file_ids: ids, files: [bad()] } },
      };
      const { provisionFiles, provisionToCodeEnv } = buildHarness({
        contexts: [['agent-a', context]],
        vectorImpl: embedExcept({ bad: refusal }),
      });
      // A second search finishes while the first batch is still uploading its code file.
      wrapUpload(provisionToCodeEnv, async (upload) => {
        const files = await provisionFiles(['file_search'], 'agent-a');
        expect(getProvisionedFileNotice(files, 'file_search')).toContain('"bad.txt"');
        return upload();
      });

      const files = await provisionFiles([Constants.EXECUTE_CODE, 'file_search'], 'agent-a');
      expect(getProvisionedFileNotice(files, 'file_search')).toContain(
        '"bad.txt" (agent file ID: bad)',
      );
      expect(context.tool_resources?.file_search).toMatchObject({ file_ids: ['good'], files: [] });
      expect(ids).toEqual(['bad', 'good']);
    });

    it('searches files indexed earlier when the only new one is refused', async () => {
      const { provisionFiles } = buildHarness({
        contexts: [
          [
            'agent-a',
            {
              provisionState: state([], [bad()]),
              tool_resources: { [EToolResources.file_search]: { file_ids: ['knowledge'] } },
            },
          ],
        ],
        vectorImpl: embedExcept({ bad: refusal }),
      });

      const files = await provisionFiles(['file_search'], 'agent-a');
      expect(getProvisionedFileNotice(files, 'file_search')).toContain('"bad.txt"');
    });

    it.each([
      ['an attachment', undefined],
      ['a file listed on the agent', { [EToolResources.file_search]: { file_ids: ['bad'] } }],
    ])('does not search when no file is left besides %s', async (_label, tool_resources) => {
      const { provisionFiles } = buildHarness({
        contexts: [['agent-a', { provisionState: state([], [bad()]), tool_resources }]],
        vectorImpl: embedExcept({ bad: refusal }),
      });

      for (let call = 0; call < 2; call++) {
        const error = await getUnavailable(provisionFiles(['file_search'], 'agent-a'));
        expect(error.noteFor('file_search')).toBe(
          'This tool was not run. These files could not be prepared for file search and cannot be searched: "bad.txt".',
        );
      }
    });

    it.each([
      ['an unreachable service', () => new RagEmbeddingError('RAG_EMBEDDING_REFUSED')],
      ['an unknown outcome', () => new RagEmbeddingError('RAG_EMBEDDING_OUTCOME_UNKNOWN')],
      ['any other failure', () => new Error('storage is down')],
    ])('still holds the search back after %s', async (_label, failure) => {
      const context: ProvisionToolContext = { provisionState: state([], [good(), bad()]) };
      const { provisionFiles } = buildHarness({
        contexts: [['agent-a', context]],
        vectorImpl: embedExcept({ bad: failure }),
      });

      const error = await getUnavailable(provisionFiles(['file_search'], 'agent-a'));
      expect(error.noteFor('file_search')).toContain('"bad.txt"');
      expect(context.provisionState?.vectorDBFiles).toEqual([
        expect.objectContaining({ file_id: 'bad' }),
      ]);
    });

    it('names both files while another one may still arrive', async () => {
      const vectorImpl = embedExcept({
        bad: refusal,
        late: () => new RagEmbeddingError('RAG_EMBEDDING_REFUSED'),
      });
      const late = makeFile({ file_id: 'late', filename: 'late.txt' });
      const { provisionFiles } = buildHarness({
        contexts: [['agent-a', { provisionState: state([], [good(), bad(), late]) }]],
        vectorImpl,
      });

      const error = await getUnavailable(provisionFiles(['file_search'], 'agent-a'));
      expect(error.noteFor('file_search')).toContain('"late.txt", "bad.txt"');
    });

    it('tells the search about it when the code call beside it cannot run', async () => {
      const { provisionFiles } = buildHarness({
        contexts: [['agent-a', { provisionState: state([makeFile()], [good(), bad()]) }]],
        codeImpl: jest.fn().mockRejectedValue(new Error('code service is down')),
        vectorImpl: embedExcept({ bad: refusal }),
      });

      const error = await getUnavailable(
        provisionFiles([Constants.EXECUTE_CODE, 'file_search'], 'agent-a'),
      );
      expect(error.noteFor('file_search')).toBeUndefined();
      expect(error.files).toHaveLength(0);
      expect(getProvisionedFileNotice(error.files, 'file_search')).toContain('"bad.txt"');
    });
  });

  it('tells each tool only about the files it would have read', async () => {
    const { provisionFiles } = buildHarness({
      contexts: [
        [
          'agent-a',
          {
            provisionState: state(
              [
                makeFile({ file_id: 'refused', filename: 'refused.csv' }),
                makeFile({ file_id: 'limited', filename: 'limited.csv' }),
              ],
              [makeFile({ file_id: 'searched', filename: 'searched.pdf' })],
            ),
          },
        ],
      ],
      codeImpl: jest.fn(async ({ file }: { file: TFile }) => {
        if (file.file_id === 'refused') {
          throw new Error('connect ECONNREFUSED 10.0.0.7:8000');
        }
        throw Object.assign(new Error('rate limited'), {
          code: 'CODE_API_RATE_LIMITED',
          status: 429,
        });
      }),
      vectorImpl: jest.fn().mockRejectedValue(new Error('rag unreachable at 10.0.0.8')),
    });

    const error = await getUnavailable(
      provisionFiles([Constants.EXECUTE_CODE, 'file_search'], 'agent-a'),
    );

    expect(error.noteFor(Constants.EXECUTE_CODE)).toBe(
      'This tool was not run. These files could not be handed to the code environment and are not available there: "refused.csv". The code environment has reached its rate limit for uploads, so these files are not available there yet: "limited.csv". Try again later.',
    );
    expect(error.noteFor('file_search')).toBe(
      'This tool was not run. These files could not be prepared for file search and cannot be searched: "searched.pdf".',
    );
    expect(error.noteFor('web_search')).toBeUndefined();
    expect(error.files).toEqual([]);
  });

  it('keeps uploaded files for the code call when only the search failed', async () => {
    const context: ProvisionToolContext = {
      provisionState: state([makeFile()], [makeFile({ file_id: 'searched' })]),
    };
    const { provisionFiles } = buildHarness({
      contexts: [['agent-a', context]],
      vectorImpl: jest.fn().mockRejectedValue(new Error('rag unreachable')),
    });

    const error = await getUnavailable(
      provisionFiles([Constants.EXECUTE_CODE, 'file_search'], 'agent-a'),
    );

    expect(error.noteFor(Constants.EXECUTE_CODE)).toBeUndefined();
    expect(error.files.map((file) => file.id)).toEqual(['remote-1']);
    expect(context.pendingProvisionedCodeFiles).toBeUndefined();
  });

  it('leaves uploaded files for a later call when the only code call cannot run', async () => {
    const { provisionFiles } = buildHarness({
      contexts: [
        ['agent-a', { provisionState: state([makeFile()], [makeFile({ file_id: 'searched' })]) }],
      ],
      vectorImpl: jest.fn().mockRejectedValue(new Error('rag unreachable')),
    });

    const error = await getUnavailable(
      provisionFiles([Constants.BASH_PROGRAMMATIC_TOOL_CALLING], 'agent-a'),
    );
    expect(error.noteFor(Constants.BASH_PROGRAMMATIC_TOOL_CALLING)).toContain('file search');
    expect(error.files).toEqual([]);

    const files = await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    expect(files.map((file) => file.id)).toEqual(['remote-1']);
  });

  it('ignores tool batches that need neither code nor search', async () => {
    const { provisionFiles, provisionToCodeEnv, provisionToVectorDB } = buildHarness({
      contexts: [['agent-a', { provisionState: state([makeFile()], [makeFile()]) }]],
    });

    await provisionFiles(['web_search'], 'agent-a');

    expect(provisionToCodeEnv).not.toHaveBeenCalled();
    expect(provisionToVectorDB).not.toHaveBeenCalled();
  });
});

describe('createProvisionFilesCallback batched code uploads', () => {
  type BatchParams = Parameters<NonNullable<ProvisionCallbackDeps['provisionBatchToCodeEnv']>>[0];
  type BatchResult = Awaited<
    ReturnType<NonNullable<ProvisionCallbackDeps['provisionBatchToCodeEnv']>>
  >;

  const stored = (file: TFile, sandboxFilename: string | undefined, session: string) => {
    const ref: CodeEnvRef = {
      kind: 'user',
      id: 'user-1',
      storage_session_id: session,
      file_id: `remote-${file.file_id}`,
    };
    return {
      referenceSet: { codeEnvRefs: { default: ref } },
      refUpdate: { file_id: file.file_id, routeKey: 'default', ref },
      sandboxFilename: sandboxFilename ?? file.filename,
    };
  };

  function batchHarness(
    contexts: Array<[string, ProvisionToolContext]>,
    batchImpl?: (params: BatchParams) => Promise<BatchResult>,
  ) {
    let sessions = 0;
    const provisionBatchToCodeEnv = jest.fn(
      batchImpl ??
        (async ({ files }: BatchParams): Promise<BatchResult> => {
          const session = `batch-${++sessions}`;
          return files.map(({ file, sandboxFilename, onUploadStart }) => {
            onUploadStart?.();
            return { status: 'fulfilled', value: stored(file, sandboxFilename, session) };
          });
        }),
    );
    const provisionToCodeEnv = jest.fn(
      async ({
        file,
        sandboxFilename,
      }: Parameters<ProvisionCallbackDeps['provisionToCodeEnv']>[0]) =>
        stored(file, sandboxFilename, `single-${file.file_id}`),
    );
    const fileStorage = {
      recovery: createFileProvisionRecovery(),
      acquireFileProvision: jest.fn(async (_claim: FileStorageClaim) => true),
      releaseFileProvision: jest.fn(async (_claim: FileStorageClaim) => true),
      commitFileProvision: jest.fn(async (_commit: FileProvisionCommit) => true),
    };
    return {
      provisionBatchToCodeEnv,
      provisionToCodeEnv,
      fileStorage,
      provisionFiles: createProvisionFilesCallback({
        req,
        fileStorage,
        agentToolContexts: new Map(contexts),
        provisionToCodeEnv,
        provisionBatchToCodeEnv,
        provisionToVectorDB: jest.fn() as never,
        updateFile: jest.fn(),
        updateCodeEnvRef: jest.fn(),
        addEmbeddedEntity: jest.fn(),
      }),
    };
  }

  const files = (count: number): TFile[] =>
    Array.from({ length: count }, (_, index) =>
      makeFile({ file_id: `file-${index}`, filename: `data-${index}.csv` }),
    );

  it('sends every queued file of a tool batch in one request and applies each result', async () => {
    const queued = files(5);
    const provisionState = state(queued, []);
    const context: ProvisionToolContext = { provisionState };
    const h = batchHarness([['agent-a', context]]);

    const provisioned = await h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a');

    expect(h.provisionBatchToCodeEnv).toHaveBeenCalledTimes(1);
    expect(h.provisionToCodeEnv).not.toHaveBeenCalled();
    const [request] = h.provisionBatchToCodeEnv.mock.calls[0];
    expect(request.entity_id).toBeUndefined();
    expect(request.files.map(({ file }) => file.file_id).sort()).toEqual(
      queued.map((file) => file.file_id).sort(),
    );
    expect(provisioned.map((file) => [file.id, file.storage_session_id]).sort()).toEqual(
      queued.map((file) => [`remote-${file.file_id}`, 'batch-1']).sort(),
    );
    expect(h.fileStorage.commitFileProvision).toHaveBeenCalledTimes(5);
    expect(h.fileStorage.releaseFileProvision).toHaveBeenCalledTimes(5);
    expect(provisionState.codeEnvFiles).toEqual([]);
    expect(context.tool_resources?.execute_code?.files?.map((file) => file.file_id).sort()).toEqual(
      queued.map((file) => file.file_id).sort(),
    );
  });

  it('keeps each resource identity in its own request', async () => {
    const queued = files(4);
    const h = batchHarness([
      ['agent-a', { provisionState: state(queued, [], ['file-0', 'file-1']) }],
    ]);

    await h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a');

    expect(
      h.provisionBatchToCodeEnv.mock.calls
        .map(([{ entity_id, files: sent }]) => [
          entity_id,
          sent.map(({ file }) => file.file_id).sort(),
        ])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ['agent-a', ['file-0', 'file-1']],
      [undefined, ['file-2', 'file-3']],
    ]);
  });

  it('streams a file it cannot size while the rest share a request', async () => {
    const queued = files(3);
    queued[1] = makeFile({ file_id: 'file-1', filename: 'data-1.csv', bytes: undefined });
    const h = batchHarness([['agent-a', { provisionState: state(queued, []) }]]);

    await h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a');

    expect(h.provisionToCodeEnv).toHaveBeenCalledTimes(1);
    expect(h.provisionToCodeEnv.mock.calls[0][0].file.file_id).toBe('file-1');
    expect(h.provisionBatchToCodeEnv).toHaveBeenCalledTimes(1);
    expect(
      h.provisionBatchToCodeEnv.mock.calls[0][0].files.map(({ file }) => file.file_id).sort(),
    ).toEqual(['file-0', 'file-2']);
  });

  it('uploads without a file whose claim was denied', async () => {
    const queued = files(3);
    const provisionState = state(queued, []);
    const h = batchHarness([['agent-a', { provisionState }]]);
    h.fileStorage.acquireFileProvision.mockImplementation(
      async ({ file_id }: FileStorageClaim) => file_id !== 'file-1',
    );

    await expect(h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a')).rejects.toThrow(
      'Failed to provision 1 file(s)',
    );

    expect(h.provisionBatchToCodeEnv).toHaveBeenCalledTimes(1);
    expect(
      h.provisionBatchToCodeEnv.mock.calls[0][0].files.map(({ file }) => file.file_id).sort(),
    ).toEqual(['file-0', 'file-2']);
    expect(provisionState.codeEnvFiles.map((file) => file.file_id)).toEqual(['file-1']);
  });

  it('shares one request between agents that queue the same files', async () => {
    const queued = files(3);
    const h = batchHarness([
      ['agent-a', { provisionState: state([...queued], []) }],
      ['agent-b', { provisionState: state([...queued], []) }],
    ]);

    const [first, second] = await Promise.all([
      h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a'),
      h.provisionFiles([Constants.EXECUTE_CODE], 'agent-b'),
    ]);

    expect(h.provisionBatchToCodeEnv).toHaveBeenCalledTimes(1);
    expect(first.map((file) => file.id).sort()).toEqual(second.map((file) => file.id).sort());
    expect(h.fileStorage.commitFileProvision).toHaveBeenCalledTimes(3);
  });

  it('reports one rate-limit failure for the turn and keeps every file queued', async () => {
    const rateLimit = Object.assign(new Error('Code API rate limit reached'), {
      name: 'CodeApiRateLimitError',
      code: 'CODE_API_RATE_LIMITED',
      status: 429,
      statusCode: 429,
      retryAfterMs: 219_000,
    });
    const queued = files(30);
    const provisionState = state(queued, []);
    const h = batchHarness([['agent-a', { provisionState }]], async ({ files: sent }) => {
      for (const { onUploadStart } of sent) {
        onUploadStart?.();
        onUploadStart?.('rejected');
      }
      throw rateLimit;
    });
    const { logger } = jest.requireMock('@librechat/data-schemas');
    logger.error.mockClear();

    await expect(h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a')).rejects.toMatchObject({
      code: 'CODE_API_RATE_LIMITED',
      cause: rateLimit,
    });

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(provisionState.codeEnvFiles).toHaveLength(30);
    expect(h.fileStorage.releaseFileProvision).toHaveBeenCalledTimes(30);
  });

  it('reports the longest wait when separate requests were rate limited', async () => {
    const limited = (retryAfterMs: number) =>
      Object.assign(new Error(`retry in ${retryAfterMs}`), {
        code: 'CODE_API_RATE_LIMITED',
        status: 429,
        retryAfterMs,
      });
    const waits = [30_000, 219_000];
    const errors = waits.map(limited);
    const h = batchHarness(
      [['agent-a', { provisionState: state(files(2), [], ['file-0']) }]],
      async ({ entity_id }) => {
        throw errors[entity_id ? 0 : 1];
      },
    );

    const error = await getUnavailable(h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a'));
    expect(error.code).toBe('CODE_API_RATE_LIMITED');
    expect(error.noteFor(Constants.EXECUTE_CODE)).toContain('Try again in 219 seconds.');
  });

  it('names the rate limit when other files failed for another reason', async () => {
    const rateLimit = Object.assign(new Error('Code API rate limit reached'), {
      code: 'CODE_API_RATE_LIMITED',
      status: 429,
      retryAfterMs: 262_000,
    });
    const unknown = new Error('File provisioning outcome is unknown');
    const h = batchHarness(
      [['agent-a', { provisionState: state(files(3), []) }]],
      async ({ files: sent }) =>
        sent.map(({ file }) => ({
          status: 'rejected',
          reason: file.file_id === 'file-0' ? unknown : rateLimit,
        })),
    );

    await expect(h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a')).rejects.toMatchObject({
      message:
        'Failed to provision 3 file(s) to the code environment; aborting tool execution rather than running without them. The Code API rate limit turned away 2 of them (retry in 262s)',
      code: ErrorTypes.CODE_FILES_REFUSED,
      errors: expect.arrayContaining([unknown, rateLimit]),
    });
  });

  it('retries only the file a request refused', async () => {
    const refused = new Error('Code API did not store "data-1.csv"');
    const queued = files(3);
    const provisionState = state(queued, []);
    let refuse = true;
    const h = batchHarness([['agent-a', { provisionState }]], async ({ files: sent }) =>
      sent.map(({ file, sandboxFilename, onUploadStart }) => {
        onUploadStart?.();
        if (refuse && file.file_id === 'file-1') {
          onUploadStart?.('rejected');
          return { status: 'rejected', reason: refused };
        }
        return { status: 'fulfilled', value: stored(file, sandboxFilename, 'batch') };
      }),
    );

    await expect(h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a')).rejects.toMatchObject({
      cause: refused,
      errors: [refused],
    });
    expect(provisionState.codeEnvFiles.map((file) => file.file_id)).toEqual(['file-1']);

    refuse = false;
    const provisioned = await h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    expect(h.provisionBatchToCodeEnv).toHaveBeenCalledTimes(2);
    expect(
      h.provisionBatchToCodeEnv.mock.calls[1][0].files.map(({ file }) => file.file_id),
    ).toEqual(['file-1']);
    expect(provisioned.map((file) => file.id).sort()).toEqual([
      'remote-file-0',
      'remote-file-1',
      'remote-file-2',
    ]);
  });
});

describe('files a tool generates during the run', () => {
  const image = (fileId = 'generated-image') =>
    makeFile({
      file_id: fileId,
      filename: `${fileId}-flux_img_abc.png`,
      type: 'image/png',
      context: FileContext.image_generation,
    });

  function harness(contexts: Array<[string, ProvisionToolContext]>) {
    const h = buildHarness({ contexts });
    return { ...h, queue: createGeneratedFileQueue({ agentToolContexts: h.agentToolContexts }) };
  }

  it('uploads an image generated earlier in the run on the next code call', async () => {
    /* The agent had nothing queued when the turn started, so it has no provisioning state
     * until the image arrives. */
    const context: ProvisionToolContext = {};
    const h = harness([['agent-a', context]]);
    const file = image();
    h.queue(Promise.resolve(file), { executingAgentId: 'agent-a' });

    const provisioned = await h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a');

    expect(h.provisionToCodeEnv).toHaveBeenCalledTimes(1);
    expect(h.provisionToCodeEnv.mock.calls[0][0]).toMatchObject({
      file: { file_id: 'generated-image' },
      entity_id: undefined,
    });
    expect(provisioned.map((codeFile) => codeFile.id)).toEqual(['remote-1']);
    /* Later code calls in the run reuse the upload instead of queueing it again. */
    expect(context.provisionState?.codeEnvFiles).toEqual([]);
    expect(context.tool_resources?.execute_code?.files?.map((f) => f.file_id)).toEqual([
      'generated-image',
    ]);
    expect(context.generatedFiles).toBeUndefined();
  });

  it('waits for an image that is still being saved', async () => {
    const h = harness([['agent-a', {}]]);
    let finishSave: (file: TFile) => void = () => undefined;
    h.queue(
      new Promise<TFile>((resolve) => {
        finishSave = resolve;
      }),
      { executingAgentId: 'agent-a' },
    );

    const provisioning = h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.provisionToCodeEnv).not.toHaveBeenCalled();

    finishSave(image());
    await provisioning;
    expect(h.provisionToCodeEnv).toHaveBeenCalledTimes(1);
  });

  it('makes a concurrent code call wait for the same image and uploads it once', async () => {
    const h = harness([['agent-a', {}]]);
    let finishSave: (file: TFile) => void = () => undefined;
    h.queue(
      new Promise<TFile>((resolve) => {
        finishSave = resolve;
      }),
      { executingAgentId: 'agent-a' },
    );

    const first = h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    const second = h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    finishSave(image());
    const results = await Promise.all([first, second]);

    expect(results.map((files) => files.map((codeFile) => codeFile.id))).toEqual([
      ['remote-1'],
      ['remote-1'],
    ]);
    expect(h.provisionToCodeEnv).toHaveBeenCalledTimes(1);
  });

  it('stops waiting for a save once the tool call is cancelled', async () => {
    const h = harness([['agent-a', {}]]);
    h.queue(new Promise<TFile>(() => undefined), { executingAgentId: 'agent-a' });
    const controller = new AbortController();

    const provisioning = h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a', controller.signal);
    controller.abort(new Error('stopped'));

    await expect(provisioning).rejects.toThrow('stopped');
    expect(h.provisionToCodeEnv).not.toHaveBeenCalled();
  });

  it('fails the next code call once for images that could not be saved', async () => {
    /* The code may need the image, so the call says it is missing instead of running without
     * it. The image never reached storage, so later calls run with what was saved. */
    const h = harness([['agent-a', {}]]);
    const outage = new Error('storage unavailable at s3://private-bucket');
    const failed = Promise.reject(outage);
    failed.catch(() => undefined);
    h.queue(failed, { executingAgentId: 'agent-a' });
    h.queue(Promise.resolve(null), { executingAgentId: 'agent-a' });
    h.queue(Promise.resolve(image()), { executingAgentId: 'agent-a' });

    const call = h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    await expect(call).rejects.toMatchObject({
      message: expect.stringMatching(/^Failed to save 2 generated file\(s\)/),
      cause: outage,
    });
    await expect(call).rejects.not.toThrow(/private-bucket/);
    expect(h.provisionToCodeEnv).not.toHaveBeenCalled();

    const provisioned = await h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    expect(provisioned.map((codeFile) => codeFile.id)).toEqual(['remote-1']);
    expect(h.provisionToCodeEnv).toHaveBeenCalledTimes(1);
  });

  it('still prepares the files of a search beside a code call missing an image', async () => {
    const h = harness([['agent-a', { provisionState: state([], [makeFile()]) }]]);
    h.queue(Promise.resolve(null), { executingAgentId: 'agent-a' });

    const error = await getUnavailable(
      h.provisionFiles([Constants.EXECUTE_CODE, 'file_search'], 'agent-a'),
    );

    expect(error.noteFor(Constants.EXECUTE_CODE)).toContain('1 generated file(s)');
    expect(error.noteFor('file_search')).toBeUndefined();
    expect(h.provisionToVectorDB).toHaveBeenCalledTimes(1);
  });

  it('keeps the image with the agent that generated it', async () => {
    const h = harness([
      ['agent-a', {}],
      ['agent-b', {}],
    ]);
    h.queue(Promise.resolve(image()), { executingAgentId: 'agent-a' });

    await expect(h.provisionFiles([Constants.EXECUTE_CODE], 'agent-b')).resolves.toEqual([]);
    expect(h.provisionToCodeEnv).not.toHaveBeenCalled();

    await h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    expect(h.provisionToCodeEnv).toHaveBeenCalledTimes(1);
  });

  it('holds the image until a code tool runs', async () => {
    const context: ProvisionToolContext = { provisionState: state([], []) };
    const h = harness([['agent-a', context]]);
    h.queue(Promise.resolve(image()), { executingAgentId: 'agent-a' });

    await h.provisionFiles([EToolResources.file_search], 'agent-a');
    expect(h.provisionToVectorDB).not.toHaveBeenCalled();
    expect(context.generatedFiles).toHaveLength(1);

    await h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    expect(h.provisionToCodeEnv).toHaveBeenCalledTimes(1);
  });

  it('queues an image a routed child generated on that execution only', async () => {
    const source: ProvisionToolContext = {};
    const shared: ProvisionToolContext = {};
    const routed: ProvisionToolContext = {};
    const executionContext = { rootRunId: 'root', depth: 1 } as SubagentExecutionContext;
    const queue = createGeneratedFileQueue({
      agentToolContexts: new Map([['agent-a', source]]),
      resolveExecutionContext: (_agentId, context) =>
        context === executionContext ? routed : undefined,
      resolveSharedContext: () => shared,
    });

    queue(Promise.resolve(image()), { executingAgentId: 'agent-a', executionContext });

    expect(routed.generatedFiles).toHaveLength(1);
    expect(shared.generatedFiles).toBeUndefined();
    expect(source.generatedFiles).toBeUndefined();
  });

  it('queues an image a shared-file execution generated on that execution context', async () => {
    /* With file sharing active, each execution provisions in a context of its own. */
    const source: ProvisionToolContext = {};
    const execution: ProvisionToolContext = {};
    const queue = createGeneratedFileQueue({
      agentToolContexts: new Map([['agent-a', source]]),
      resolveExecutionContext: () => undefined,
      resolveSharedContext: (agentId) => (agentId === 'agent-a' ? execution : undefined),
    });

    queue(Promise.resolve(image()), { executingAgentId: 'agent-a' });

    expect(execution.generatedFiles).toHaveLength(1);
    expect(source.generatedFiles).toBeUndefined();
  });
});

describe('oversized Code API file rejections (HTTP 413)', () => {
  const payloadTooLargeError = () =>
    Object.assign(
      new Error(
        'Error uploading code environment file: Request failed with status code 413 The server responded with status 413: Request failed with status code 413',
      ),
      { isAxiosError: true, response: { status: 413 } },
    );

  it('skips a 413-rejected file instead of aborting the tool call and keeps other files provisioned', async () => {
    const oversized = makeFile({
      file_id: 'big-pdf',
      filename: 'scan.pdf',
      type: 'application/pdf',
      bytes: 60 * 1024 * 1024,
    });
    const small = makeFile({
      file_id: 'small-csv',
      filename: 'notes.csv',
      type: 'text/csv',
      bytes: 1024,
    });
    const provisionState = state([oversized, small], []);
    const registry = createCodeApiUploadRegistry();
    const requestWithUser = {
      user: { id: 'user-1' },
    } as unknown as ServerRequest;
    const h = buildHarness({
      contexts: [['agent-a', { provisionState }]],
      codeImpl: jest.fn(async ({ file, sandboxFilename, onUploadStart }) => {
        onUploadStart?.();
        if (file.file_id === 'big-pdf') {
          onUploadStart?.('rejected');
          throw payloadTooLargeError();
        }
        return {
          referenceSet: {
            codeEnvRefs: {
              default: {
                kind: 'user',
                id: 'u1',
                storage_session_id: 'sess-1',
                file_id: `remote-${file.file_id}`,
              },
            },
          },
          refUpdate: {
            file_id: file.file_id,
            routeKey: 'default',
            ref: {
              kind: 'user',
              id: 'u1',
              storage_session_id: 'sess-1',
              file_id: `remote-${file.file_id}`,
            },
          },
          sandboxFilename: sandboxFilename ?? file.filename,
        };
      }),
    });
    const provisionFiles = createProvisionFilesCallback({
      req: requestWithUser,
      fileStorage: h.fileStorage,
      uploadRegistry: registry,
      agentToolContexts: h.agentToolContexts,
      provisionToCodeEnv: h.provisionToCodeEnv as never,
      provisionToVectorDB: h.provisionToVectorDB as never,
      updateFile: h.updateFile,
      updateCodeEnvRef: h.updateCodeEnvRef,
      addEmbeddedEntity: h.addEmbeddedEntity,
    });

    const provisioned = await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');

    expect(provisioned).toEqual([
      expect.objectContaining({ id: 'remote-small-csv', name: 'notes.csv' }),
    ]);
    expect(getProvisionedFileNotice(provisioned, Constants.EXECUTE_CODE)).toContain(
      '"scan.pdf" (60 MB)',
    );
    expect(getProvisionedFileNotice(provisioned, Constants.EXECUTE_CODE)).toContain(
      'upload size limit',
    );
    expect(provisionState.codeEnvFiles).toEqual([]);
    expect(provisionState.tooLargeCodeFiles?.map((f) => f.file_id)).toEqual(['big-pdf']);

    const second = await provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    expect(second).toEqual([]);
    expect(getProvisionedFileNotice(second, Constants.EXECUTE_CODE)).toBeUndefined();
    /** The model is told once, while the files stay known for every later call. */
    for (const files of [provisioned, second]) {
      expect(getOversizedFiles(files)).toEqual([{ path: 'scan.pdf', size: 60 * 1024 * 1024 }]);
    }
    expect(h.provisionToCodeEnv).toHaveBeenCalledTimes(2);
  });

  it('still aborts on transient errors alongside a 413 and delivers the oversized notice on retry', async () => {
    const oversized = makeFile({
      file_id: 'big-pdf',
      filename: 'scan.pdf',
      bytes: 30 * 1024 * 1024,
    });
    const flaky = makeFile({
      file_id: 'flaky-csv',
      filename: 'flaky.csv',
      bytes: 1024,
    });
    const provisionState = state([oversized, flaky], []);
    let failFlaky = true;
    const h = buildHarness({
      contexts: [['agent-a', { provisionState }]],
      codeImpl: jest.fn(async ({ file, sandboxFilename, onUploadStart }) => {
        onUploadStart?.();
        if (file.file_id === 'big-pdf') {
          onUploadStart?.('rejected');
          throw payloadTooLargeError();
        }
        if (failFlaky) {
          onUploadStart?.('rejected');
          throw Object.assign(new Error('temporary outage'), { response: { status: 503 } });
        }
        return {
          referenceSet: {
            codeEnvRefs: {
              default: {
                kind: 'user',
                id: 'u1',
                storage_session_id: 'sess-1',
                file_id: 'remote-flaky',
              },
            },
          },
          refUpdate: {
            file_id: file.file_id,
            routeKey: 'default',
            ref: {
              kind: 'user',
              id: 'u1',
              storage_session_id: 'sess-1',
              file_id: 'remote-flaky',
            },
          },
          sandboxFilename: sandboxFilename ?? file.filename,
        };
      }),
    });

    await expect(h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a')).rejects.toThrow(
      'Failed to provision 1 file(s)',
    );
    expect(provisionState.codeEnvFiles.map((f) => f.file_id)).toEqual(['flaky-csv']);

    failFlaky = false;
    const recovered = await h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    expect(recovered).toEqual([expect.objectContaining({ id: 'remote-flaky', name: 'flaky.csv' })]);
    expect(getProvisionedFileNotice(recovered, Constants.EXECUTE_CODE)).toContain(
      '"scan.pdf" (30 MB)',
    );
  });

  it('keeps the path of a large file that shares its name with another attachment', async () => {
    const file = { filename: 'report.pdf', type: 'application/pdf' };
    const large = makeFile({
      ...file,
      file_id: 'large',
      bytes: 60 * 1024 * 1024,
      createdAt: new Date(1_000),
    });
    const small = makeFile({ ...file, file_id: 'small', bytes: 10, createdAt: new Date(2_000) });
    const paths = new Map<string, string | undefined>();
    const ref = { kind: 'user', id: 'u1', storage_session_id: 'sess-1', file_id: 'remote-small' };
    const h = buildHarness({
      contexts: [['agent-a', { provisionState: state([large, small], []) }]],
      codeImpl: jest.fn(async ({ file: { file_id }, sandboxFilename, onUploadStart }) => {
        paths.set(file_id, sandboxFilename);
        onUploadStart?.();
        if (file_id === 'large') {
          onUploadStart?.('rejected');
          throw payloadTooLargeError();
        }
        return {
          referenceSet: { codeEnvRefs: { default: ref } },
          refUpdate: { file_id, routeKey: 'default', ref },
          sandboxFilename,
        };
      }),
    });

    const first = await h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    const second = await h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a');

    expect(paths.get('small')).toBe('report.pdf');
    expect(paths.get('large')).toMatch(/^report-\w+\.pdf$/);
    for (const files of [first, second]) {
      expect(getOversizedFiles(files)).toEqual([{ path: paths.get('large'), size: large.bytes }]);
    }
  });

  it('clears stale oversized entries once a re-queued file provisions successfully', async () => {
    const file = makeFile({
      file_id: 'resized-pdf',
      filename: 'report.pdf',
      bytes: 2 * 1024 * 1024,
    });
    const provisionState = {
      ...state([file], []),
      tooLargeCodeFiles: [file],
    };
    const ctx: ProvisionToolContext = {
      provisionState,
      pendingOversizedCodeFiles: [file],
    };
    const h = buildHarness({
      contexts: [['agent-a', ctx]],
    });

    const provisioned = await h.provisionFiles([Constants.EXECUTE_CODE], 'agent-a');
    expect(provisioned).toHaveLength(1);
    expect(provisionState.tooLargeCodeFiles).toBeUndefined();
    expect(ctx.pendingOversizedCodeFiles).toBeUndefined();
    expect(getProvisionedFileNotice(provisioned, Constants.EXECUTE_CODE)).toBeUndefined();
  });
});
