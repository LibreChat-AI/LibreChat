import type { AgentResourceFileInput } from './deletion';
import {
  buildDeleteFilesResponse,
  deleteAgentResourceFiles,
  partitionAgentResourceFiles,
  PARTIAL_FILE_DELETION_MESSAGE,
} from './deletion';

describe('delete files response', () => {
  it('reports the caller’s success message when nothing failed', () => {
    expect(
      buildDeleteFilesResponse({ deletedFileIds: ['file-1'], failedFileIds: [] }, 'All gone'),
    ).toEqual({
      message: 'All gone',
      deletedFileIds: ['file-1'],
      failedFileIds: [],
    });
  });

  it('includes trashedFileIds when files moved to Trash', () => {
    expect(buildDeleteFilesResponse({ trashedFileIds: ['file-1'] }, 'Unlinked')).toEqual({
      message: 'Unlinked',
      deletedFileIds: [],
      failedFileIds: [],
      trashedFileIds: ['file-1'],
    });
  });

  it('names the partial failure so a 200 is not read as a clean delete', () => {
    expect(
      buildDeleteFilesResponse(
        { deletedFileIds: ['file-1'], failedFileIds: ['file-2'] },
        'All gone',
      ),
    ).toEqual({
      message: PARTIAL_FILE_DELETION_MESSAGE,
      deletedFileIds: ['file-1'],
      failedFileIds: ['file-2'],
    });
  });

  it('answers with empty lists when there was nothing to delete', () => {
    expect(buildDeleteFilesResponse(undefined, 'All gone')).toEqual({
      message: 'All gone',
      deletedFileIds: [],
      failedFileIds: [],
    });
  });
});

type TestFile = { file_id: string; filename: string };

const input = (
  file_id: string,
  owner: string | null,
  trashedAt?: Date | null,
): AgentResourceFileInput<TestFile> => ({
  file_id,
  owner,
  ...(trashedAt !== undefined && { trashedAt }),
  file: { file_id, filename: `${file_id}.txt` },
});

describe('partition agent resource files', () => {
  const userId = 'user-1';
  const owned = input('owned', userId);
  const foreign = input('foreign', 'user-2');

  it('makes an attached active file the caller owns a candidate for Trash', () => {
    expect(
      partitionAgentResourceFiles({
        requestedFileIds: ['owned'],
        attachedFileIds: ['owned'],
        files: [owned],
        toolResource: 'file_search',
        userId,
      }),
    ).toEqual({ ownedFiles: [owned], unlinkOnlyFiles: [] });
  });

  it('only unlinks an attached file owned by someone else', () => {
    expect(
      partitionAgentResourceFiles({
        requestedFileIds: ['foreign'],
        attachedFileIds: ['foreign'],
        files: [foreign],
        toolResource: 'file_search',
        userId,
      }),
    ).toEqual({
      ownedFiles: [],
      unlinkOnlyFiles: [{ tool_resource: 'file_search', file_id: 'foreign' }],
    });
  });

  it('only unlinks an attached file already in Trash or missing metadata', () => {
    expect(
      partitionAgentResourceFiles({
        requestedFileIds: ['trashed', 'missing'],
        attachedFileIds: ['trashed', 'missing'],
        files: [input('trashed', userId, new Date())],
        toolResource: 'file_search',
        userId,
      }),
    ).toEqual({
      ownedFiles: [],
      unlinkOnlyFiles: [
        { tool_resource: 'file_search', file_id: 'trashed' },
        { tool_resource: 'file_search', file_id: 'missing' },
      ],
    });
  });

  it('selects the caller’s own record when another user shares the same file_id', () => {
    const callerRecord = input('shared-id', userId);
    expect(
      partitionAgentResourceFiles({
        requestedFileIds: ['shared-id'],
        attachedFileIds: ['shared-id'],
        files: [input('shared-id', 'user-2'), callerRecord, input('shared-id', 'user-3')],
        toolResource: 'context',
        userId,
      }),
    ).toEqual({ ownedFiles: [callerRecord], unlinkOnlyFiles: [] });
  });

  it('does not treat an ownerless record as the caller’s', () => {
    expect(
      partitionAgentResourceFiles({
        requestedFileIds: ['orphan'],
        attachedFileIds: ['orphan'],
        files: [input('orphan', null)],
        toolResource: 'file_search',
        userId,
      }),
    ).toEqual({
      ownedFiles: [],
      unlinkOnlyFiles: [{ tool_resource: 'file_search', file_id: 'orphan' }],
    });
  });

  it('ignores files the tool resource does not hold', () => {
    expect(
      partitionAgentResourceFiles({
        requestedFileIds: ['owned', 'elsewhere'],
        attachedFileIds: ['owned'],
        files: [owned, input('elsewhere', userId)],
        toolResource: 'file_search',
        userId,
      }),
    ).toEqual({ ownedFiles: [owned], unlinkOnlyFiles: [] });
  });

  it('splits a mixed request and counts each file once', () => {
    expect(
      partitionAgentResourceFiles({
        requestedFileIds: ['owned', 'foreign', 'owned'],
        attachedFileIds: ['owned', 'foreign'],
        files: [owned, foreign],
        toolResource: 'ocr',
        userId,
      }),
    ).toEqual({
      ownedFiles: [owned],
      unlinkOnlyFiles: [{ tool_resource: 'ocr', file_id: 'foreign' }],
    });
  });
});

describe('delete agent resource files', () => {
  const userId = 'user-1';
  const tenantId = 'tenant-1';

  const makeDeps = (usedFileIds: string[] = [], calls: string[] = []) => ({
    removeAgentResourceFiles: jest.fn().mockImplementation(() => {
      calls.push('unlink');
      return Promise.resolve(undefined);
    }),
    getUsedFileIds: jest.fn().mockImplementation(() => {
      calls.push('checkUsed');
      return Promise.resolve(usedFileIds);
    }),
    trashFile: jest.fn().mockImplementation(() => {
      calls.push('trash');
      return Promise.resolve(true);
    }),
  });

  const run = (
    files: Array<AgentResourceFileInput<TestFile>>,
    deps: ReturnType<typeof makeDeps>,
    attachedFileIds?: string[],
  ) =>
    deleteAgentResourceFiles(
      {
        agentId: 'agent_1',
        toolResource: 'file_search',
        requestedFileIds: files.map((file) => file.file_id),
        attachedFileIds: attachedFileIds ?? files.map((file) => file.file_id),
        files,
        userId,
        tenantId,
      },
      deps,
    );

  it('only unlinks a file already in Trash even when this agent is its last holder', async () => {
    const deps = makeDeps();
    const file = { ...input('trashed', userId), trashedAt: new Date() };
    const result = await run([file], deps);
    expect(deps.removeAgentResourceFiles).toHaveBeenCalledWith({
      agent_id: 'agent_1',
      files: [{ tool_resource: 'file_search', file_id: 'trashed' }],
    });
    expect(deps.getUsedFileIds).not.toHaveBeenCalled();
    expect(deps.trashFile).not.toHaveBeenCalled();
    expect(result).toEqual({
      unlinkedFileIds: ['trashed'],
      trashedFileIds: [],
    });
  });

  it('unlinks before checking references, then moves an unused owned file to Trash', async () => {
    const calls: string[] = [];
    const deps = makeDeps([], calls);
    const result = await run([input('owned', userId)], deps);

    expect(calls).toEqual(['unlink', 'checkUsed', 'trash']);
    expect(deps.removeAgentResourceFiles).toHaveBeenCalledWith({
      agent_id: 'agent_1',
      files: [{ tool_resource: 'file_search', file_id: 'owned' }],
    });
    expect(deps.getUsedFileIds).toHaveBeenCalledWith(['owned'], tenantId);
    expect(deps.trashFile).toHaveBeenCalledWith(
      { userId, tenantId, fileId: 'owned' },
      expect.any(Date),
      expect.any(Date),
      expect.any(Date),
    );
    expect(result).toEqual({
      unlinkedFileIds: ['owned'],
      trashedFileIds: ['owned'],
    });
  });

  it('keeps an owned file that anything else still references, unlinking it only', async () => {
    const deps = makeDeps(['shared']);
    const result = await run([input('shared', userId)], deps);

    expect(deps.removeAgentResourceFiles).toHaveBeenCalledWith({
      agent_id: 'agent_1',
      files: [{ tool_resource: 'file_search', file_id: 'shared' }],
    });
    expect(deps.trashFile).not.toHaveBeenCalled();
    expect(result).toEqual({
      unlinkedFileIds: ['shared'],
      trashedFileIds: [],
    });
  });

  it('moves the unused file to Trash and keeps the used one in the same request', async () => {
    const deps = makeDeps(['shared']);
    const result = await run([input('shared', userId), input('owned', userId)], deps);

    expect(deps.removeAgentResourceFiles).toHaveBeenCalledWith({
      agent_id: 'agent_1',
      files: [
        { tool_resource: 'file_search', file_id: 'shared' },
        { tool_resource: 'file_search', file_id: 'owned' },
      ],
    });
    expect(result).toEqual({
      unlinkedFileIds: ['shared', 'owned'],
      trashedFileIds: ['owned'],
    });
  });

  it('unlinks a foreign file without checking references or moving it to Trash', async () => {
    const deps = makeDeps();
    const result = await run([input('foreign', 'user-2')], deps);

    expect(deps.removeAgentResourceFiles).toHaveBeenCalledWith({
      agent_id: 'agent_1',
      files: [{ tool_resource: 'file_search', file_id: 'foreign' }],
    });
    expect(deps.getUsedFileIds).not.toHaveBeenCalled();
    expect(deps.trashFile).not.toHaveBeenCalled();
    expect(result).toEqual({
      unlinkedFileIds: ['foreign'],
      trashedFileIds: [],
    });
  });

  it('touches nothing when the tool resource holds none of the requested files', async () => {
    const deps = makeDeps();
    const result = await run([input('owned', userId)], deps, []);

    expect(deps.removeAgentResourceFiles).not.toHaveBeenCalled();
    expect(deps.getUsedFileIds).not.toHaveBeenCalled();
    expect(deps.trashFile).not.toHaveBeenCalled();
    expect(result).toEqual({ unlinkedFileIds: [], trashedFileIds: [] });
  });

  it('moves no file to Trash if unlinking fails', async () => {
    const deps = makeDeps();
    deps.removeAgentResourceFiles.mockRejectedValueOnce(new Error('db write failed'));

    await expect(run([input('owned', userId)], deps)).rejects.toThrow('db write failed');
    expect(deps.getUsedFileIds).not.toHaveBeenCalled();
    expect(deps.trashFile).not.toHaveBeenCalled();
  });

  it('still completes the unlink when moving to Trash fails, leaving the file in the library', async () => {
    const deps = makeDeps();
    deps.getUsedFileIds.mockRejectedValueOnce(new Error('scan unavailable'));

    const result = await run([input('owned', userId)], deps);

    expect(result).toEqual({ unlinkedFileIds: ['owned'], trashedFileIds: [] });
    expect(deps.trashFile).not.toHaveBeenCalled();
  });

  it('reports only files whose Trash move actually succeeded', async () => {
    const deps = makeDeps();
    deps.trashFile.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    const result = await run([input('moved', userId), input('locked', userId)], deps);

    expect(result).toEqual({
      unlinkedFileIds: ['moved', 'locked'],
      trashedFileIds: ['moved'],
    });
  });
});
