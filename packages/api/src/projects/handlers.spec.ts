import { ChatProjectError } from '@librechat/data-schemas';
import { MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH } from 'librechat-data-provider';
import type { Response } from 'express';
import { createProjectHandlers } from './handlers';

const projectId = '507f1f77bcf86cd799439011';

function request(overrides: Record<string, unknown> = {}) {
  return {
    user: { id: 'owner', tenantId: 'tenant-a' },
    params: {},
    query: {},
    body: {},
    ...overrides,
  } as never;
}

function response() {
  const result = { statusCode: 200, body: undefined as unknown };
  const res = {
    status: jest.fn((statusCode: number) => {
      result.statusCode = statusCode;
      return res;
    }),
    json: jest.fn((body: unknown) => {
      result.body = body;
      return res;
    }),
  } as unknown as Response;
  return { res, result };
}

function setup(overrides: Partial<Parameters<typeof createProjectHandlers>[0]> = {}) {
  const deps = {
    listChatProjects: jest.fn(),
    createChatProject: jest.fn().mockResolvedValue({ _id: projectId }),
    getChatProject: jest.fn().mockResolvedValue({ _id: projectId, user: 'owner', file_ids: [] }),
    getChatProjectView: jest.fn().mockResolvedValue({ _id: projectId, user: 'owner' }),
    updateChatProject: jest.fn().mockResolvedValue({ _id: projectId }),
    deleteChatProject: jest.fn().mockResolvedValue({ deletedCount: 1, modifiedCount: 1 }),
    assignConversationToProject: jest.fn(),
    addChatProjectFile: jest.fn(),
    removeChatProjectFile: jest.fn(),
    getProjectFiles: jest.fn().mockResolvedValue([]),
    getAvailableProjectFiles: jest.fn().mockResolvedValue({ files: [], nextCursor: null }),
    ...overrides,
  };
  return { handlers: createProjectHandlers(deps), deps };
}

describe('ChatProject handlers', () => {
  it.each([
    ['Project files are turned off', 403, 'CHAT_PROJECT_FILES_OFF'],
    ['Project file too large', 400, 'CHAT_PROJECT_FILE_TOO_LARGE'],
    ['Project file type not allowed', 400, 'CHAT_PROJECT_FILE_TYPE'],
    ['Project storage limit reached', 409, 'CHAT_PROJECT_STORAGE_LIMIT'],
  ] as const)('maps the attach refusal "%s" to %i %s', async (message, status, code) => {
    const { handlers } = setup({
      addChatProjectFile: jest.fn().mockRejectedValue(new ChatProjectError(code, message)),
    });
    const { res, result } = response();
    await handlers.addProjectFile(request({ params: { projectId }, body: { file_id: 'f' } }), res);

    expect(result.statusCode).toBe(status);
    expect(result.body).toEqual({ error: message, code });
  });

  it('answers 500 for an attach failure that is not a typed refusal', async () => {
    const { handlers } = setup({
      addChatProjectFile: jest.fn().mockRejectedValue(new Error('Project files are turned off')),
    });
    const { res, result } = response();
    await handlers.addProjectFile(request({ params: { projectId }, body: { file_id: 'f' } }), res);
    expect(result.statusCode).toBe(500);
  });

  describe('turned-off fields and the project cap', () => {
    const off = { projects: { maxInstructionsLength: 0, maxDescriptionLength: 0 } };

    it.each([
      ['create', { name: 'P', instructions: 'Be terse.' }],
      ['create', { name: 'P', description: 'About' }],
      ['update', { instructions: 'Be terse.' }],
      ['update', { description: 'About' }],
    ])('refuses a turned-off field on %s', async (action, body) => {
      const { handlers, deps } = setup();
      const { res, result } = response();
      const req = request({ body, config: off, params: { projectId } });
      await (action === 'create'
        ? handlers.createProject(req, res)
        : handlers.updateProject(req, res));

      expect(result.statusCode).toBe(400);
      expect(String((result.body as { error: string }).error)).toMatch(/turned off/);
      expect(deps.createChatProject).not.toHaveBeenCalled();
      expect(deps.updateChatProject).not.toHaveBeenCalled();
    });

    it('still accepts clearing a turned-off field', async () => {
      const { handlers, deps } = setup();
      const { res, result } = response();
      await handlers.updateProject(
        request({
          body: { instructions: '', description: '' },
          config: off,
          params: { projectId },
        }),
        res,
      );
      expect(result.statusCode).toBe(200);
      expect(deps.updateChatProject).toHaveBeenCalled();
    });

    it('answers 409 with a stable code when the user is at the cap', async () => {
      const { handlers } = setup({
        createChatProject: jest
          .fn()
          .mockRejectedValue(new ChatProjectError('CHAT_PROJECT_LIMIT', 'Project limit reached')),
      });
      const { res, result } = response();
      await handlers.createProject(request({ body: { name: 'P' } }), res);

      expect(result.statusCode).toBe(409);
      expect(result.body).toEqual({ error: 'Project limit reached', code: 'CHAT_PROJECT_LIMIT' });
    });
  });

  it.each([
    ['non-string', 42],
    ['oversized', 'x'.repeat(MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH + 1)],
  ])('rejects %s instructions on create before persistence', async (_label, instructions) => {
    const { handlers, deps } = setup();
    const { res, result } = response();
    await handlers.createProject(request({ body: { name: 'Project', instructions } }), res);
    expect(result.statusCode).toBe(400);
    expect(deps.createChatProject).not.toHaveBeenCalled();
  });

  it('rejects invalid update instructions before persistence', async () => {
    const { handlers, deps } = setup();
    const { res, result } = response();
    await handlers.updateProject(
      request({ params: { projectId }, body: { instructions: null } }),
      res,
    );
    expect(result.statusCode).toBe(400);
    expect(deps.updateChatProject).not.toHaveBeenCalled();
  });

  it('passes a contextRevision through and maps a stale one to a 409 conflict', async () => {
    const { handlers, deps } = setup({
      updateChatProject: jest.fn().mockRejectedValue(new Error('Project revision conflict')),
    });
    const { res, result } = response();
    await handlers.updateProject(
      request({ params: { projectId }, body: { name: 'Renamed', contextRevision: 3 } }),
      res,
    );
    expect(deps.updateChatProject).toHaveBeenCalledWith(
      'owner',
      projectId,
      { name: 'Renamed', contextRevision: 3 },
      undefined,
    );
    expect(result.statusCode).toBe(409);
    expect(result.body).toEqual({
      message: 'Project was changed by another session',
      code: 'CHAT_PROJECT_CONFLICT',
    });
  });

  it('keeps last-writer behavior when contextRevision is absent and rejects invalid values', async () => {
    const updateChatProject = jest.fn().mockResolvedValue({ _id: projectId });
    const { handlers } = setup({ updateChatProject });
    const ok = response();
    await handlers.updateProject(request({ params: { projectId }, body: { name: 'A' } }), ok.res);
    expect(ok.result.statusCode).toBe(200);
    expect(updateChatProject.mock.calls[0][2]).toEqual({ name: 'A' });

    const bad = response();
    await handlers.updateProject(
      request({ params: { projectId }, body: { name: 'A', contextRevision: -1 } }),
      bad.res,
    );
    expect(bad.result.statusCode).toBe(400);
    expect(updateChatProject).toHaveBeenCalledTimes(1);
  });

  it('refuses an over-long description instead of storing a shortened one', async () => {
    const { handlers, deps } = setup();
    const description = 'd'.repeat(41);
    const config = { config: { projects: { maxDescriptionLength: 40 } } };

    const created = response();
    await handlers.createProject(
      request({ body: { name: 'Project', description }, ...config }),
      created.res,
    );
    expect(created.result.statusCode).toBe(400);
    expect(created.result.body).toEqual({ error: 'description must be at most 40 characters' });
    expect(deps.createChatProject).not.toHaveBeenCalled();

    const updated = response();
    await handlers.updateProject(
      request({ params: { projectId }, body: { description }, ...config }),
      updated.res,
    );
    expect(updated.result.statusCode).toBe(400);
    expect(deps.updateChatProject).not.toHaveBeenCalled();
  });

  it('rejects attachments before persistence when RAG is disabled @scenario:rag-disabled', async () => {
    const { handlers, deps } = setup({
      isRagEnabled: () => false,
      addChatProjectFile: jest.fn().mockResolvedValue({ _id: projectId }),
    });
    const { res, result } = response();
    await handlers.addProjectFile(
      request({ params: { projectId }, body: { file_id: 'file-1' } }),
      res,
    );
    expect(result.statusCode).toBe(409);
    expect(result.body).toEqual({ error: 'Project file search is disabled' });
    expect(deps.addChatProjectFile).not.toHaveBeenCalled();
  });

  it('attaches a file when RAG is configured @scenario:rag-enabled', async () => {
    const project = { _id: projectId, file_ids: ['file-1'] };
    const { handlers } = setup({
      isRagEnabled: () => true,
      addChatProjectFile: jest.fn().mockResolvedValue(project),
    });
    const { res, result } = response();
    await handlers.addProjectFile(
      request({ params: { projectId }, body: { file_id: 'file-1' } }),
      res,
    );
    expect(result.statusCode).toBe(200);
    expect(result.body).toEqual(project);
  });

  it('surfaces atomic resource errors without pretending the attach succeeded', async () => {
    const { handlers } = setup({
      addChatProjectFile: jest.fn().mockRejectedValue(new Error('Project file limit reached')),
    });
    const { res, result } = response();
    await handlers.addProjectFile(
      request({ params: { projectId }, body: { file_id: 'file-1' } }),
      res,
    );
    expect(result.statusCode).toBe(409);
    expect(result.body).toEqual({ error: 'Project file limit reached' });
  });

  it('keeps missing resource references as unavailable placeholders', async () => {
    const { handlers } = setup({
      getChatProject: jest.fn().mockResolvedValue({
        _id: projectId,
        user: 'owner',
        tenantId: 'tenant-a',
        file_ids: ['gone'],
      }),
    });
    const { res, result } = response();
    await handlers.listProjectFiles(request({ params: { projectId } }), res);
    expect(result.statusCode).toBe(200);
    expect(result.body).toEqual([{ file_id: 'gone', availability: 'unavailable' }]);
  });

  it.each(['listProjectFiles', 'listAvailableProjectFiles'] as const)(
    '%s treats an empty caller tenant as no tenant for a tenantless project',
    async (handler) => {
      const { handlers } = setup({
        getChatProject: jest
          .fn()
          .mockResolvedValue({ _id: projectId, user: 'owner', file_ids: [] }),
      });
      const { res, result } = response();
      await handlers[handler](
        request({ user: { id: 'owner', tenantId: '' }, params: { projectId } }),
        res,
      );
      expect(result.statusCode).toBe(200);
    },
  );

  it('denies attached-file metadata for a foreign tenant', async () => {
    const { handlers, deps } = setup({
      getChatProject: jest.fn().mockResolvedValue({
        _id: projectId,
        user: 'owner',
        tenantId: 'tenant-b',
        file_ids: ['attached'],
      }),
    });
    const { res, result } = response();
    await handlers.listProjectFiles(request({ params: { projectId } }), res);
    expect(result.statusCode).toBe(404);
    expect(deps.getProjectFiles).not.toHaveBeenCalled();
  });

  it('excludes extracted text from available-file metadata', async () => {
    const file = {
      file_id: 'candidate',
      filename: 'candidate.txt',
      filepath: '/uploads/candidate.txt',
      object: 'file',
      type: 'text/plain',
      bytes: 10,
      usage: 0,
      embedded: true,
      context: 'message_attachment',
      user: 'owner',
      tenantId: 'tenant-a',
      text: 'must not be returned',
    };
    const { handlers } = setup({
      getChatProject: jest.fn().mockResolvedValue({
        _id: projectId,
        user: 'owner',
        tenantId: 'tenant-a',
        file_ids: ['attached'],
      }),
      getAvailableProjectFiles: jest.fn().mockResolvedValue({
        files: [file],
        nextCursor: 'next',
      }),
    });
    const { res, result } = response();

    await handlers.listAvailableProjectFiles(
      request({
        params: { projectId },
        query: { limit: '2', cursor: projectId, search: 'candidate' },
      }),
      res,
    );

    expect(result.statusCode).toBe(200);
    expect(result.body).toMatchObject({ files: [{ file_id: 'candidate' }] });
    expect(result.body).not.toHaveProperty('files.0.text');
  });

  it('returns available-file timestamps the picker card dates itself by', async () => {
    const createdAt = new Date('2026-03-01T12:00:00.000Z');
    const updatedAt = new Date('2026-03-14T12:00:00.000Z');
    const base = {
      filepath: '/uploads/candidate.txt',
      object: 'file' as const,
      type: 'text/plain',
      bytes: 10,
      usage: 0,
      embedded: true,
      context: 'message_attachment',
      user: 'owner',
      tenantId: 'tenant-a',
    };
    const { handlers } = setup({
      getChatProject: jest.fn().mockResolvedValue({
        _id: projectId,
        user: 'owner',
        tenantId: 'tenant-a',
        file_ids: [],
      }),
      getAvailableProjectFiles: jest.fn().mockResolvedValue({
        files: [
          { ...base, _id: 'a', file_id: 'dated', filename: 'dated.txt', createdAt, updatedAt },
          { ...base, _id: 'b', file_id: 'legacy', filename: 'legacy.txt' },
        ],
        nextCursor: null,
      }),
    });
    const { res, result } = response();

    await handlers.listAvailableProjectFiles(request({ params: { projectId } }), res);

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(JSON.stringify(result.body));
    expect(body.files[0]).toMatchObject({
      file_id: 'dated',
      createdAt: createdAt.toISOString(),
      updatedAt: updatedAt.toISOString(),
    });
    expect(body.files[1]).not.toHaveProperty('createdAt');
    expect(body.files[1]).not.toHaveProperty('updatedAt');
  });

  it.each([{ limit: '0' }, { limit: '51' }, { limit: '1.5' }, { limit: 'nope' }])(
    'rejects invalid available-file limit %# before project access',
    async (query) => {
      const { handlers, deps } = setup();
      const { res, result } = response();
      await handlers.listAvailableProjectFiles(request({ params: { projectId }, query }), res);
      expect(result.statusCode).toBe(400);
      expect(deps.getChatProject).not.toHaveBeenCalled();
    },
  );

  it('rejects malformed available-file cursors before project access', async () => {
    const { handlers, deps } = setup();
    const { res, result } = response();
    await handlers.listAvailableProjectFiles(
      request({ params: { projectId }, query: { cursor: 'malformed' } }),
      res,
    );
    expect(result.statusCode).toBe(400);
    expect(deps.getChatProject).not.toHaveBeenCalled();
  });
  it('denies available-file metadata for a foreign tenant', async () => {
    const { handlers, deps } = setup({
      getChatProject: jest.fn().mockResolvedValue({
        _id: projectId,
        user: 'owner',
        tenantId: 'tenant-b',
        file_ids: [],
      }),
    });
    const { res, result } = response();
    await handlers.listAvailableProjectFiles(request({ params: { projectId } }), res);
    expect(result.statusCode).toBe(404);
    expect(deps.getAvailableProjectFiles).not.toHaveBeenCalled();
  });
});

describe('ChatProject handlers - sharing', () => {
  it('records the creator as the project owner in the ACL', async () => {
    const grantPermission = jest.fn().mockResolvedValue(undefined);
    const { handlers } = setup({ grantPermission });
    const { res, result } = response();
    await handlers.createProject(request({ body: { name: 'Team' } }), res);
    expect(result.statusCode).toBe(201);
    expect(grantPermission).toHaveBeenCalledWith({
      principalType: 'user',
      principalId: 'owner',
      resourceType: 'chatProject',
      resourceId: projectId,
      accessRoleId: 'chatProject_owner',
      grantedBy: 'owner',
    });
  });

  it('still creates the project when the owner grant fails', async () => {
    const grantPermission = jest.fn().mockRejectedValue(new Error('acl down'));
    const { handlers } = setup({ grantPermission });
    const { res, result } = response();
    await handlers.createProject(request({ body: { name: 'Team' } }), res);
    expect(result.statusCode).toBe(201);
  });

  it("lists a shared project's files in its owner's scope", async () => {
    const getProjectFiles = jest.fn().mockResolvedValue([]);
    const { handlers } = setup({
      getProjectFiles,
      getChatProject: jest.fn().mockResolvedValue({
        _id: projectId,
        user: 'owner',
        tenantId: 'tenant-a',
        file_ids: ['owner-file'],
      }),
    });
    const { res, result } = response();
    await handlers.listProjectFiles(
      request({ user: { id: 'member', tenantId: 'tenant-a' }, params: { projectId } }),
      res,
    );
    expect(result.statusCode).toBe(200);
    expect(getProjectFiles).toHaveBeenCalledWith(expect.objectContaining({ userId: 'owner' }));
  });

  it('withholds the file picker from members, who cannot attach files', async () => {
    const getAvailableProjectFiles = jest.fn();
    const { handlers } = setup({
      getAvailableProjectFiles,
      getChatProject: jest.fn().mockResolvedValue({
        _id: projectId,
        user: 'owner',
        tenantId: 'tenant-a',
        file_ids: [],
      }),
    });
    const { res, result } = response();
    await handlers.listAvailableProjectFiles(
      request({ user: { id: 'member', tenantId: 'tenant-a' }, params: { projectId } }),
      res,
    );
    expect(result.statusCode).toBe(404);
    expect(getAvailableProjectFiles).not.toHaveBeenCalled();
  });

  it("returns the member's view of a shared project", async () => {
    const getChatProjectView = jest
      .fn()
      .mockResolvedValue({ _id: projectId, user: 'owner', isShared: true, permissions: 1 });
    const { handlers } = setup({ getChatProjectView });
    const { res, result } = response();
    await handlers.getProject(
      request({ user: { id: 'member', tenantId: 'tenant-a' }, params: { projectId } }),
      res,
    );
    expect(result.statusCode).toBe(200);
    expect(getChatProjectView).toHaveBeenCalledWith('member', projectId);
    expect(result.body).toMatchObject({ isShared: true, permissions: 1 });
  });

  it("returns an editor's own view after an update, not the owner's document", async () => {
    const getChatProjectView = jest
      .fn()
      .mockResolvedValue({ _id: projectId, user: 'owner', isShared: true, permissions: 3 });
    const { handlers } = setup({
      getChatProjectView,
      updateChatProject: jest
        .fn()
        .mockResolvedValue({ _id: projectId, user: 'owner', conversationCount: 9 }),
    });
    const { res, result } = response();
    await handlers.updateProject(
      request({ user: { id: 'editor' }, params: { projectId }, body: { name: 'Renamed' } }),
      res,
    );
    expect(result.statusCode).toBe(200);
    expect(getChatProjectView).toHaveBeenCalledWith('editor', projectId);
    expect(result.body).toMatchObject({ isShared: true, permissions: 3 });
    expect(result.body).not.toHaveProperty('conversationCount', 9);
  });
});
