import { logger } from '@librechat/data-schemas';
import { SystemRoles } from 'librechat-data-provider';
import type { Response } from 'express';
import type { PromptRequest, PromptHandlersDeps } from './handlers';
import type { PromptDatabase, ResolvedPrompt } from './types';
import type { PromptService } from './service';
import { contentFilterBlockResponse } from '../middleware/contentFilter';
import { createPromptHandlers, toResolveResponse } from './handlers';
import { LangfusePromptRequestError } from '../langfuse/prompts';
import { createPromptService } from './service';
import { PromptStoreError } from './errors';

function mockReq(overrides: Record<string, unknown> = {}): PromptRequest {
  return {
    user: { id: 'u1' },
    params: {},
    query: {},
    body: {},
    ...overrides,
  } as unknown as PromptRequest;
}

interface MockRes {
  statusCode: number;
  body: unknown;
  status: jest.Mock;
  send: jest.Mock;
  json: jest.Mock;
}

function mockRes(): Response & MockRes {
  const res: MockRes = {
    statusCode: 200,
    body: undefined,
    status: jest.fn((code: number) => {
      res.statusCode = code;
      return res;
    }),
    send: jest.fn((data: unknown) => {
      res.body = data;
      return res;
    }),
    json: jest.fn((data: unknown) => {
      res.body = data;
      return res;
    }),
  };
  return res as unknown as Response & MockRes;
}

function makeService(overrides: Partial<PromptService> = {}): PromptService {
  return {
    resolvePrompt: jest.fn(),
    // Defaults to native so tests that don't set a source still reach resolvePrompt.
    readPromptGroup: jest.fn().mockResolvedValue({ _id: groupId, source: 'native' }),
    listRevisions: jest.fn(),
    getListPromptGroupsByAccess: jest.fn(),
    getPrompts: jest.fn().mockResolvedValue([]),
    createPromptGroup: jest.fn(),
    savePrompt: jest.fn(),
    getPromptGroup: jest.fn(),
    getPrompt: jest.fn(),
    incrementPromptGroupUsage: jest.fn(),
    updatePromptGroup: jest.fn(),
    makePromptProduction: jest.fn(),
    deletePrompt: jest.fn(),
    deletePromptGroup: jest.fn(),
    ...overrides,
  } as unknown as PromptService;
}

function makeDeps(overrides: Partial<PromptHandlersDeps> = {}): PromptHandlersDeps {
  return {
    service: makeService(),
    getPromptGroupAccessContext: jest.fn(),
    getEffectivePermissions: jest.fn(),
    ...overrides,
  };
}

const groupId = '507f1f77bcf86cd799439011';
const promptId = '507f1f77bcf86cd799439012';

describe('prompt product facts', () => {
  it('records creation and initial deployment only after a successful write', async () => {
    const productTracker = jest.fn();
    const service = makeService({
      createPromptGroup: jest.fn().mockResolvedValue({
        ok: true,
        value: { prompt: { _id: promptId, groupId }, group: { _id: groupId } },
      }),
    });
    await createPromptHandlers(makeDeps({ service })).createPromptGroup(
      mockReq({
        body: { prompt: { prompt: 'private content' }, group: { name: 'private name' } },
        productTracking: { enabled: true },
        productTracker,
      }),
      mockRes(),
    );
    expect(productTracker.mock.calls.map(([fact]) => fact)).toEqual([
      {
        name: 'librechat.prompts.created',
        feature: 'prompts',
        source: 'native',
        groupId,
      },
      {
        name: 'librechat.prompts.deployed',
        feature: 'prompts',
        source: 'native',
        groupId,
        deployment: 'initial',
      },
    ]);
  });

  it.each(['explicit', 'automatic'])(
    'records a changed %s promotion and keeps its response',
    async (deployment) => {
      const productTracker = jest.fn();
      const service = makeService({
        makePromptProduction: jest.fn().mockResolvedValue({
          ok: true,
          value: { message: 'Prompt production made successfully' },
          groupId,
          changed: true,
        }),
      });
      const res = mockRes();
      await createPromptHandlers(makeDeps({ service })).makePromptProduction(
        mockReq({
          params: { promptId },
          body: { deployment },
          productTracking: { enabled: true },
          productTracker,
        }),
        res,
      );
      expect(res.body).toEqual({ message: 'Prompt production made successfully' });
      expect(productTracker.mock.calls[0][0]).toEqual({
        name: 'librechat.prompts.deployed',
        feature: 'prompts',
        source: 'native',
        groupId,
        deployment,
      });
    },
  );

  it.each([false, undefined])(
    'does not report a promotion without a confirmed change (%p)',
    async (changed) => {
      const productTracker = jest.fn();
      const service = makeService({
        makePromptProduction: jest
          .fn()
          .mockResolvedValue({ ok: true, value: {}, groupId, changed }),
      });
      await createPromptHandlers(makeDeps({ service })).makePromptProduction(
        mockReq({
          params: { promptId },
          productTracking: { enabled: true },
          productTracker,
        }),
        mockRes(),
      );
      expect(productTracker).not.toHaveBeenCalled();
    },
  );

  it('promotes with an unknown deployment label and records it as explicit', async () => {
    const productTracker = jest.fn();
    const service = makeService({
      makePromptProduction: jest
        .fn()
        .mockResolvedValue({ ok: true, value: {}, groupId, changed: true }),
    });
    const res = mockRes();
    await createPromptHandlers(makeDeps({ service })).makePromptProduction(
      mockReq({
        params: { promptId },
        body: { deployment: 'private content' },
        productTracking: { enabled: true },
        productTracker,
      }),
      res,
    );
    expect(res.statusCode).toBe(200);
    expect(service.makePromptProduction).toHaveBeenCalled();
    expect(productTracker.mock.calls[0][0]).toMatchObject({ deployment: 'explicit' });
    expect(JSON.stringify(productTracker.mock.calls)).not.toContain('private');
  });

  it('does not turn failed writes or disabled tracking into facts', async () => {
    const productTracker = jest.fn();
    const service = makeService({
      savePrompt: jest
        .fn()
        .mockRejectedValue(new PromptStoreError('write', new Error('private content'))),
    });
    const handlers = createPromptHandlers(makeDeps({ service }));
    await handlers.savePrompt(
      mockReq({ productTracking: { enabled: true }, productTracker }),
      mockRes(),
    );
    expect(productTracker).not.toHaveBeenCalled();
    jest.mocked(service.savePrompt).mockResolvedValue({
      ok: true,
      value: { prompt: { _id: promptId, groupId, author: 'u1', prompt: 'private' } },
    });
    await handlers.savePrompt(
      mockReq({ productTracking: { enabled: false }, productTracker }),
      mockRes(),
    );
    expect(productTracker).not.toHaveBeenCalled();
  });
});

/** The shape `canAccessPromptViaGroup` stores on a non-bypass request. */
function withLoadedRevision(overrides: Record<string, unknown> = {}): PromptRequest {
  return mockReq({
    params: { promptId },
    resourceAccess: { resourceInfo: { _id: groupId, prompt: { _id: promptId, groupId } } },
    ...overrides,
  });
}

describe('createPromptHandlers linked-instructions cache clearing', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('makePromptProduction', () => {
    it('clears the production key for the promoted revision’s group', async () => {
      const invalidateLinkedPrompt = jest.fn().mockResolvedValue(undefined);
      const service = makeService({
        makePromptProduction: jest.fn().mockResolvedValue({
          ok: true,
          value: { message: 'Prompt production made successfully' },
          groupId,
        }),
      });
      const handlers = createPromptHandlers(makeDeps({ service, invalidateLinkedPrompt }));
      const res = mockRes();

      await handlers.makePromptProduction(withLoadedRevision(), res);

      expect(invalidateLinkedPrompt).toHaveBeenCalledTimes(1);
      expect(invalidateLinkedPrompt).toHaveBeenCalledWith(groupId, []);
      expect(res.statusCode).toBe(200);
    });

    it('does not clear the cache when the promote is rejected', async () => {
      const invalidateLinkedPrompt = jest.fn();
      const service = makeService({
        makePromptProduction: jest
          .fn()
          .mockResolvedValue({ ok: false, error: { type: 'invalid_input', message: 'bad' } }),
      });
      const handlers = createPromptHandlers(makeDeps({ service, invalidateLinkedPrompt }));
      const res = mockRes();

      await handlers.makePromptProduction(withLoadedRevision(), res);

      expect(invalidateLinkedPrompt).not.toHaveBeenCalled();
    });

    it('clears the cache from the service result when no resourceInfo was loaded (capability bypass)', async () => {
      const invalidateLinkedPrompt = jest.fn().mockResolvedValue(undefined);
      const service = makeService({
        makePromptProduction: jest.fn().mockResolvedValue({
          ok: true,
          value: { message: 'Prompt production made successfully' },
          groupId,
        }),
      });
      const handlers = createPromptHandlers(makeDeps({ service, invalidateLinkedPrompt }));
      const res = mockRes();

      await handlers.makePromptProduction(mockReq({ params: { promptId } }), res);

      expect(invalidateLinkedPrompt).toHaveBeenCalledTimes(1);
      expect(invalidateLinkedPrompt).toHaveBeenCalledWith(groupId, []);
      expect(res.statusCode).toBe(200);
    });

    it('does not clear the cache when the promoted revision has no group id', async () => {
      const invalidateLinkedPrompt = jest.fn();
      const service = makeService({
        makePromptProduction: jest.fn().mockResolvedValue({
          ok: true,
          value: { message: 'Prompt production made successfully' },
        }),
      });
      const handlers = createPromptHandlers(makeDeps({ service, invalidateLinkedPrompt }));
      const res = mockRes();

      await handlers.makePromptProduction(withLoadedRevision(), res);

      expect(invalidateLinkedPrompt).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(200);
    });
  });

  describe('deletePrompt', () => {
    it('clears the production key and an exact key for the deleted revision', async () => {
      const invalidateLinkedPrompt = jest.fn().mockResolvedValue(undefined);
      const service = makeService({
        deletePrompt: jest
          .fn()
          .mockResolvedValue({ ok: true, value: { prompt: 'Prompt deleted successfully' } }),
      });
      const handlers = createPromptHandlers(makeDeps({ service, invalidateLinkedPrompt }));
      const res = mockRes();

      await handlers.deletePrompt(mockReq({ params: { promptId }, query: { groupId } }), res);

      expect(invalidateLinkedPrompt).toHaveBeenCalledTimes(1);
      expect(invalidateLinkedPrompt).toHaveBeenCalledWith(groupId, [promptId]);
    });

    it('does not clear the cache when the delete is rejected', async () => {
      const invalidateLinkedPrompt = jest.fn();
      const service = makeService({
        deletePrompt: jest
          .fn()
          .mockResolvedValue({ ok: false, error: { type: 'invalid_input', message: 'bad' } }),
      });
      const handlers = createPromptHandlers(makeDeps({ service, invalidateLinkedPrompt }));
      const res = mockRes();

      await handlers.deletePrompt(mockReq({ params: { promptId }, query: { groupId } }), res);

      expect(invalidateLinkedPrompt).not.toHaveBeenCalled();
    });
  });

  describe('deletePromptGroup', () => {
    it('asks the service to collect revision ids and clears an exact key for each', async () => {
      const invalidateLinkedPrompt = jest.fn().mockResolvedValue(undefined);
      const deletePromptGroup = jest.fn().mockResolvedValue({
        ok: true,
        value: {
          message: 'Prompt group deleted successfully',
          promptIds: ['prompt-1', 'prompt-2'],
        },
      });
      const service = makeService({ deletePromptGroup });
      const handlers = createPromptHandlers(makeDeps({ service, invalidateLinkedPrompt }));
      const res = mockRes();

      await handlers.deletePromptGroup(mockReq({ params: { groupId } }), res);

      expect(deletePromptGroup).toHaveBeenCalledWith({
        groupId,
        loadedGroup: undefined,
        collectPromptIds: true,
      });
      expect(invalidateLinkedPrompt).toHaveBeenCalledTimes(1);
      expect(invalidateLinkedPrompt).toHaveBeenCalledWith(groupId, ['prompt-1', 'prompt-2']);
      // The wire shape is unchanged: promptIds is for cache clearing only.
      expect(res.body).toEqual({ message: 'Prompt group deleted successfully' });
    });

    it('does not ask the service to collect revision ids when no cache dependency is wired', async () => {
      const deletePromptGroup = jest
        .fn()
        .mockResolvedValue({ ok: true, value: { message: 'Prompt group deleted successfully' } });
      const service = makeService({ deletePromptGroup });
      const handlers = createPromptHandlers(makeDeps({ service }));
      const res = mockRes();

      await handlers.deletePromptGroup(mockReq({ params: { groupId } }), res);

      expect(deletePromptGroup).toHaveBeenCalledWith({
        groupId,
        loadedGroup: undefined,
        collectPromptIds: false,
      });
    });
  });

  describe('writes that do not change what a linked agent reads', () => {
    it('does not clear the cache after creating a prompt group', async () => {
      const invalidateLinkedPrompt = jest.fn();
      const service = makeService({
        createPromptGroup: jest.fn().mockResolvedValue({
          ok: true,
          value: { prompt: null, group: { _id: groupId, name: 'g' } },
        }),
      });
      const handlers = createPromptHandlers(makeDeps({ service, invalidateLinkedPrompt }));
      const res = mockRes();

      await handlers.createPromptGroup(
        mockReq({ body: { prompt: { prompt: 'x', type: 'text' }, group: { name: 'g' } } }),
        res,
      );

      expect(res.statusCode).toBe(200);
      expect(invalidateLinkedPrompt).not.toHaveBeenCalled();
    });

    it('does not clear the cache after adding a revision', async () => {
      const invalidateLinkedPrompt = jest.fn();
      const service = makeService({
        savePrompt: jest.fn().mockResolvedValue({ ok: true, value: { prompt: {} } }),
      });
      const handlers = createPromptHandlers(makeDeps({ service, invalidateLinkedPrompt }));
      const res = mockRes();

      await handlers.savePrompt(
        mockReq({ params: { groupId }, body: { prompt: { prompt: 'x', type: 'text' } } }),
        res,
      );

      expect(res.statusCode).toBe(200);
      expect(invalidateLinkedPrompt).not.toHaveBeenCalled();
    });

    it('forwards the group canAccessPromptGroupResource already loaded to savePrompt', async () => {
      const loadedGroupRecord = { _id: groupId, source: 'native' };
      const savePrompt = jest.fn().mockResolvedValue({ ok: true, value: { prompt: {} } });
      const service = makeService({ savePrompt });
      const handlers = createPromptHandlers(makeDeps({ service }));
      const res = mockRes();

      await handlers.savePrompt(
        mockReq({
          params: { groupId },
          body: { prompt: { prompt: 'x', type: 'text' } },
          resourceAccess: { resourceInfo: loadedGroupRecord },
        }),
        res,
      );

      expect(res.statusCode).toBe(200);
      expect(savePrompt).toHaveBeenCalledWith(
        expect.objectContaining({ loadedGroup: loadedGroupRecord }),
      );
    });

    it('forwards the loaded group to updatePromptGroup', async () => {
      const loadedGroupRecord = { _id: groupId, source: 'native' };
      const updatePromptGroup = jest.fn().mockResolvedValue({ ok: true, value: { _id: groupId } });
      const service = makeService({ updatePromptGroup });
      const handlers = createPromptHandlers(makeDeps({ service }));
      const res = mockRes();

      await handlers.updatePromptGroup(
        mockReq({
          params: { groupId },
          body: { name: 'Renamed' },
          resourceAccess: { resourceInfo: loadedGroupRecord },
        }),
        res,
      );

      expect(res.statusCode).toBe(200);
      expect(updatePromptGroup).toHaveBeenCalledWith(
        expect.objectContaining({ loadedGroup: loadedGroupRecord }),
      );
    });

    it('forwards the loaded group to deletePromptGroup', async () => {
      const loadedGroupRecord = { _id: groupId, source: 'native' };
      const deletePromptGroup = jest
        .fn()
        .mockResolvedValue({ ok: true, value: { message: 'Prompt group deleted successfully' } });
      const service = makeService({ deletePromptGroup });
      const handlers = createPromptHandlers(makeDeps({ service }));
      const res = mockRes();

      await handlers.deletePromptGroup(
        mockReq({ params: { groupId }, resourceAccess: { resourceInfo: loadedGroupRecord } }),
        res,
      );

      expect(res.statusCode).toBe(200);
      expect(deletePromptGroup).toHaveBeenCalledWith({
        groupId,
        loadedGroup: loadedGroupRecord,
        collectPromptIds: false,
      });
    });
  });

  describe('read_only rejection', () => {
    it('maps read_only to 403 with the externally-managed message', async () => {
      const service = makeService({
        updatePromptGroup: jest
          .fn()
          .mockResolvedValue({ ok: false, error: { type: 'read_only', source: 'langfuse' } }),
      });
      const handlers = createPromptHandlers(makeDeps({ service }));
      const res = mockRes();

      await handlers.updatePromptGroup(
        mockReq({ params: { groupId }, body: { name: 'Renamed' } }),
        res,
      );

      expect(res.statusCode).toBe(403);
      expect(res.body).toEqual({
        code: 'read_only',
        error: 'Externally managed prompts are read-only',
      });
    });

    it('does not clear the cache when deletePromptGroup is rejected as read_only', async () => {
      const invalidateLinkedPrompt = jest.fn();
      const service = makeService({
        deletePromptGroup: jest
          .fn()
          .mockResolvedValue({ ok: false, error: { type: 'read_only', source: 'langfuse' } }),
      });
      const handlers = createPromptHandlers(makeDeps({ service, invalidateLinkedPrompt }));
      const res = mockRes();

      await handlers.deletePromptGroup(mockReq({ params: { groupId } }), res);

      expect(res.statusCode).toBe(403);
      expect(res.body).toEqual({
        code: 'read_only',
        error: 'Externally managed prompts are read-only',
      });
      expect(invalidateLinkedPrompt).not.toHaveBeenCalled();
    });

    it('does not clear the cache when makePromptProduction is rejected as read_only', async () => {
      const invalidateLinkedPrompt = jest.fn();
      const service = makeService({
        makePromptProduction: jest
          .fn()
          .mockResolvedValue({ ok: false, error: { type: 'read_only', source: 'langfuse' } }),
      });
      const handlers = createPromptHandlers(makeDeps({ service, invalidateLinkedPrompt }));
      const res = mockRes();

      await handlers.makePromptProduction(withLoadedRevision(), res);

      expect(res.statusCode).toBe(403);
      expect(res.body).toEqual({
        code: 'read_only',
        error: 'Externally managed prompts are read-only',
      });
      expect(invalidateLinkedPrompt).not.toHaveBeenCalled();
    });

    it('does not clear the cache when deletePrompt is rejected as read_only', async () => {
      const invalidateLinkedPrompt = jest.fn();
      const service = makeService({
        deletePrompt: jest
          .fn()
          .mockResolvedValue({ ok: false, error: { type: 'read_only', source: 'langfuse' } }),
      });
      const handlers = createPromptHandlers(makeDeps({ service, invalidateLinkedPrompt }));
      const res = mockRes();

      await handlers.deletePrompt(mockReq({ params: { promptId }, query: { groupId } }), res);

      expect(res.statusCode).toBe(403);
      expect(res.body).toEqual({
        code: 'read_only',
        error: 'Externally managed prompts are read-only',
      });
      expect(invalidateLinkedPrompt).not.toHaveBeenCalled();
    });
  });

  describe('cache clear failures', () => {
    it('logs a cache clear failure and still returns the write’s success response', async () => {
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => logger);
      const invalidateLinkedPrompt = jest.fn().mockRejectedValue(new Error('cache down'));
      const service = makeService({
        makePromptProduction: jest.fn().mockResolvedValue({
          ok: true,
          value: { message: 'Prompt production made successfully' },
          groupId,
        }),
      });
      const handlers = createPromptHandlers(makeDeps({ service, invalidateLinkedPrompt }));
      const res = mockRes();

      await handlers.makePromptProduction(withLoadedRevision(), res);

      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual({ message: 'Prompt production made successfully' });
      expect(errorSpy).toHaveBeenCalledWith(
        '[prompts] Failed to clear the linked-instructions cache',
        {
          groupId,
          type: 'Error',
        },
      );
    });
  });

  describe('cache clear bound', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('promote returns 200 and logs once after the limit when the clear never settles', async () => {
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => logger);
      const invalidateLinkedPrompt = jest.fn().mockReturnValue(new Promise(() => {}));
      const service = makeService({
        makePromptProduction: jest.fn().mockResolvedValue({
          ok: true,
          value: { message: 'Prompt production made successfully' },
          groupId,
        }),
      });
      const handlers = createPromptHandlers(makeDeps({ service, invalidateLinkedPrompt }));
      const res = mockRes();

      const pending = handlers.makePromptProduction(withLoadedRevision(), res);
      await jest.advanceTimersByTimeAsync(1000);
      await pending;

      expect(res.statusCode).toBe(200);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        '[prompts] Failed to clear the linked-instructions cache',
        {
          groupId,
          type: 'Error',
        },
      );
    });

    it('promote honors a configured timeout shorter than the default', async () => {
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => logger);
      const invalidateLinkedPrompt = jest.fn().mockReturnValue(new Promise(() => {}));
      const service = makeService({
        makePromptProduction: jest.fn().mockResolvedValue({
          ok: true,
          value: { message: 'Prompt production made successfully' },
          groupId,
        }),
      });
      const handlers = createPromptHandlers(makeDeps({ service, invalidateLinkedPrompt }));
      const res = mockRes();
      const req = withLoadedRevision({
        config: {
          endpoints: { agents: { linkedInstructions: { native: { cacheClearTimeoutMs: 50 } } } },
        },
      });

      const pending = handlers.makePromptProduction(req, res);
      await jest.advanceTimersByTimeAsync(50);
      await pending;

      expect(res.statusCode).toBe(200);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });

    it('deletePrompt returns 200 and logs once after the limit when the clear never settles', async () => {
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => logger);
      const invalidateLinkedPrompt = jest.fn().mockReturnValue(new Promise(() => {}));
      const service = makeService({
        deletePrompt: jest
          .fn()
          .mockResolvedValue({ ok: true, value: { prompt: 'Prompt deleted successfully' } }),
      });
      const handlers = createPromptHandlers(makeDeps({ service, invalidateLinkedPrompt }));
      const res = mockRes();

      const pending = handlers.deletePrompt(
        mockReq({ params: { promptId }, query: { groupId } }),
        res,
      );
      await jest.advanceTimersByTimeAsync(1000);
      await pending;

      expect(res.statusCode).toBe(200);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        '[prompts] Failed to clear the linked-instructions cache',
        {
          groupId,
          type: 'Error',
        },
      );
    });

    it('deletePromptGroup returns 200 and logs once after the limit when the clear never settles', async () => {
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => logger);
      const invalidateLinkedPrompt = jest.fn().mockReturnValue(new Promise(() => {}));
      const service = makeService({
        deletePromptGroup: jest.fn().mockResolvedValue({
          ok: true,
          value: { message: 'Prompt group deleted successfully', promptIds: ['prompt-1'] },
        }),
      });
      const handlers = createPromptHandlers(makeDeps({ service, invalidateLinkedPrompt }));
      const res = mockRes();

      const pending = handlers.deletePromptGroup(mockReq({ params: { groupId } }), res);
      await jest.advanceTimersByTimeAsync(1000);
      await pending;

      expect(res.statusCode).toBe(200);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        '[prompts] Failed to clear the linked-instructions cache',
        {
          groupId,
          type: 'Error',
        },
      );
    });
  });
});

describe('createPromptHandlers resolvePrompt', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function resolveReq(version?: string, group?: { source: 'native' | 'langfuse' }): PromptRequest {
    return mockReq({
      params: { groupId },
      query: version == null ? {} : { version },
      resourceAccess: group ? { resourceInfo: { _id: groupId, ...group } } : undefined,
    });
  }

  it('resolves production when no version is given, for a preloaded native group', async () => {
    const resolvePrompt = jest.fn().mockResolvedValue({
      ok: true,
      value: { source: 'native', groupId, promptId, prompt: 'Hi', type: 'text' },
    });
    const readPromptGroup = jest.fn();
    const handlers = createPromptHandlers(
      makeDeps({ service: makeService({ resolvePrompt, readPromptGroup }) }),
    );
    const res = mockRes();

    await handlers.resolvePrompt(resolveReq(undefined, { source: 'native' }), res);

    expect(readPromptGroup).not.toHaveBeenCalled();
    expect(resolvePrompt).toHaveBeenCalledWith({
      groupId,
      source: 'native',
      selection: { type: 'production' },
      loadedGroup: { _id: groupId, source: 'native' },
      filters: undefined,
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ source: 'native', groupId, promptId, prompt: 'Hi', type: 'text' });
  });

  it('resolves production when no version is given, for a preloaded Langfuse group', async () => {
    const resolvePrompt = jest.fn().mockResolvedValue({
      ok: true,
      value: {
        source: 'langfuse',
        groupId,
        prompt: 'Hi',
        type: 'text',
        version: 5,
        labels: ['production'],
      },
    });
    const readPromptGroup = jest.fn();
    const handlers = createPromptHandlers(
      makeDeps({ service: makeService({ resolvePrompt, readPromptGroup }) }),
    );
    const res = mockRes();

    await handlers.resolvePrompt(resolveReq(undefined, { source: 'langfuse' }), res);

    expect(readPromptGroup).not.toHaveBeenCalled();
    expect(resolvePrompt).toHaveBeenCalledWith({
      groupId,
      source: 'langfuse',
      selection: { type: 'production' },
      loadedGroup: { _id: groupId, source: 'langfuse' },
      filters: undefined,
    });
    expect(res.statusCode).toBe(200);
  });

  it('resolves an exact version for a Langfuse group', async () => {
    const resolvePrompt = jest.fn().mockResolvedValue({
      ok: true,
      value: {
        source: 'langfuse',
        groupId,
        prompt: 'Hi',
        type: 'text',
        version: 3,
        labels: ['production'],
      },
    });
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ resolvePrompt }) }));
    const res = mockRes();
    const loadedGroupRecord = { _id: groupId, source: 'langfuse' as const };

    await handlers.resolvePrompt(resolveReq('3', { source: 'langfuse' }), res);

    expect(resolvePrompt).toHaveBeenCalledWith({
      groupId,
      source: 'langfuse',
      selection: { type: 'exact', version: 3 },
      loadedGroup: loadedGroupRecord,
      filters: undefined,
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      source: 'langfuse',
      groupId,
      prompt: 'Hi',
      type: 'text',
      version: 3,
      labels: ['production'],
    });
  });

  it('reads the group once when a capability bypass left no loaded group, then resolves its production', async () => {
    const readPromptGroup = jest.fn().mockResolvedValue({ _id: groupId, source: 'langfuse' });
    const resolvePrompt = jest.fn().mockResolvedValue({
      ok: true,
      value: { source: 'langfuse', groupId, prompt: 'Hi', type: 'text', version: 5, labels: [] },
    });
    const handlers = createPromptHandlers(
      makeDeps({ service: makeService({ readPromptGroup, resolvePrompt }) }),
    );
    const res = mockRes();

    // No resourceAccess, as a MANAGE_PROMPTS capability bypass leaves it.
    await handlers.resolvePrompt(resolveReq(), res);

    expect(readPromptGroup).toHaveBeenCalledWith(groupId);
    expect(resolvePrompt).toHaveBeenCalledTimes(1);
    expect(resolvePrompt).toHaveBeenCalledWith({
      groupId,
      source: 'langfuse',
      selection: { type: 'production' },
      loadedGroup: { _id: groupId, source: 'langfuse' },
      filters: undefined,
    });
    expect(res.statusCode).toBe(200);
  });

  it('rejects ?version=N with 400 once a capability-bypassed read confirms the group is native', async () => {
    const readPromptGroup = jest.fn().mockResolvedValue({ _id: groupId, source: 'native' });
    const resolvePrompt = jest.fn();
    const handlers = createPromptHandlers(
      makeDeps({ service: makeService({ readPromptGroup, resolvePrompt }) }),
    );
    const res = mockRes();

    await handlers.resolvePrompt(resolveReq('2'), res);

    expect(readPromptGroup).toHaveBeenCalledWith(groupId);
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ code: 'invalid_request' });
    expect(resolvePrompt).not.toHaveBeenCalled();
  });

  it('maps a capability-bypassed read of a missing group to the same 404 as a missing selection', async () => {
    const readPromptGroup = jest.fn().mockResolvedValue(null);
    const resolvePrompt = jest.fn();
    const handlers = createPromptHandlers(
      makeDeps({ service: makeService({ readPromptGroup, resolvePrompt }) }),
    );
    const res = mockRes();

    await handlers.resolvePrompt(resolveReq(), res);

    expect(readPromptGroup).toHaveBeenCalledWith(groupId);
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ code: 'not_found' });
    expect(resolvePrompt).not.toHaveBeenCalled();
  });

  it('rejects ?version=N on a native group with 400 invalid_request, without calling the service', async () => {
    const resolvePrompt = jest.fn();
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ resolvePrompt }) }));
    const res = mockRes();

    await handlers.resolvePrompt(resolveReq('2', { source: 'native' }), res);

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ code: 'invalid_request' });
    expect(resolvePrompt).not.toHaveBeenCalled();
  });

  it.each(['0', '-1', '1.5', 'abc'])(
    'rejects an invalid version %s without calling the service',
    async (version) => {
      const resolvePrompt = jest.fn();
      const handlers = createPromptHandlers(makeDeps({ service: makeService({ resolvePrompt }) }));
      const res = mockRes();

      await handlers.resolvePrompt(resolveReq(version), res);

      expect(res.statusCode).toBe(400);
      expect(res.body).toEqual({ code: 'invalid_request' });
      expect(resolvePrompt).not.toHaveBeenCalled();
    },
  );

  it('rejects a duplicated ?version query parameter without calling the service', async () => {
    const resolvePrompt = jest.fn();
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ resolvePrompt }) }));
    const res = mockRes();
    const req = mockReq({ params: { groupId }, query: { version: ['3', '4'] } });

    await handlers.resolvePrompt(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ code: 'invalid_request' });
    expect(resolvePrompt).not.toHaveBeenCalled();
  });

  it('rejects a bracketed ?version[] query parameter without calling the service', async () => {
    const resolvePrompt = jest.fn();
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ resolvePrompt }) }));
    const res = mockRes();
    const req = mockReq({ params: { groupId }, query: { version: ['3'] } });

    await handlers.resolvePrompt(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ code: 'invalid_request' });
    expect(resolvePrompt).not.toHaveBeenCalled();
  });

  it('maps blocked_content to the shared content filter response', async () => {
    const finding = {
      detectorId: 'pii-pattern',
      ruleId: 'org-token',
      label: 'organization token',
      source: 'prompt' as const,
      field: 'text' as const,
      provenance: 'user' as const,
      fragmentId: 'prompt.text',
      fragmentPath: '/prompt/text' as const,
    };
    const resolvePrompt = jest
      .fn()
      .mockResolvedValue({ ok: false, error: { type: 'blocked_content', finding } });
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ resolvePrompt }) }));
    const res = mockRes();

    await handlers.resolvePrompt(resolveReq(), res);

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual(contentFilterBlockResponse(finding));
  });

  it('maps a native unavailable_selection to 404 not_found', async () => {
    const resolvePrompt = jest.fn().mockResolvedValue({
      ok: false,
      error: { type: 'unavailable_selection', reason: 'production' },
    });
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ resolvePrompt }) }));
    const res = mockRes();

    await handlers.resolvePrompt(resolveReq(), res);

    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ code: 'not_found' });
  });

  it('maps source_not_found to 404 with the Langfuse message', async () => {
    const resolvePrompt = jest.fn().mockResolvedValue({
      ok: false,
      error: { type: 'source_not_found', source: 'langfuse' },
    });
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ resolvePrompt }) }));
    const res = mockRes();

    await handlers.resolvePrompt(resolveReq(), res);

    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ code: 'not_found', message: 'Prompt not found in Langfuse' });
  });

  it('maps unsupported_content to 422 unsupported_type', async () => {
    const resolvePrompt = jest.fn().mockResolvedValue({
      ok: false,
      error: { type: 'unsupported_content', reason: 'chat_prompt' },
    });
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ resolvePrompt }) }));
    const res = mockRes();

    await handlers.resolvePrompt(resolveReq(), res);

    expect(res.statusCode).toBe(422);
    expect(res.body).toEqual({ code: 'unsupported_type' });
  });

  it.each([
    ['disabled', 404, { code: 'not_available' }],
    ['not_configured', 409, { code: 'not_configured' }],
    ['source_changed', 409, { code: 'source_changed' }],
  ] as const)('maps source_unavailable reason %s to %i %j', async (reason, status, body) => {
    const resolvePrompt = jest.fn().mockResolvedValue({
      ok: false,
      error: { type: 'source_unavailable', source: 'langfuse', reason },
    });
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ resolvePrompt }) }));
    const res = mockRes();

    await handlers.resolvePrompt(resolveReq(), res);

    expect(res.statusCode).toBe(status);
    expect(res.body).toEqual(body);
  });

  it('maps a thrown Langfuse timeout to 504', async () => {
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const resolvePrompt = jest
      .fn()
      .mockRejectedValue(new LangfusePromptRequestError('timeout', 'Langfuse request timed out'));
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ resolvePrompt }) }));
    const res = mockRes();

    await handlers.resolvePrompt(resolveReq(), res);

    expect(res.statusCode).toBe(504);
    expect(res.body).toEqual({ code: 'timeout' });
  });

  it('maps a thrown Langfuse 401 to 502, never 401', async () => {
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const resolvePrompt = jest
      .fn()
      .mockRejectedValue(
        new LangfusePromptRequestError('unauthorized', 'Langfuse responded with 401', 401),
      );
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ resolvePrompt }) }));
    const res = mockRes();

    await handlers.resolvePrompt(resolveReq(), res);

    expect(res.statusCode).toBe(502);
    expect(res.body).toEqual({ code: 'unauthorized' });
    expect(errorSpy).toHaveBeenCalled();
  });

  it('maps a thrown Langfuse upstream error to 502 and relays the upstream status', async () => {
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const resolvePrompt = jest
      .fn()
      .mockRejectedValue(
        new LangfusePromptRequestError('upstream', 'Langfuse responded with 500', 500),
      );
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ resolvePrompt }) }));
    const res = mockRes();

    await handlers.resolvePrompt(resolveReq(), res);

    expect(res.statusCode).toBe(502);
    expect(res.body).toEqual({ code: 'upstream', status: 500 });
  });

  it('maps a thrown read PromptStoreError to 404 not_found', async () => {
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const resolvePrompt = jest
      .fn()
      .mockRejectedValue(new PromptStoreError('read', new Error('db down')));
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ resolvePrompt }) }));
    const res = mockRes();

    await handlers.resolvePrompt(resolveReq(), res);

    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ code: 'not_found' });
  });

  it('returns 500 for an unexpected thrown error', async () => {
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const resolvePrompt = jest.fn().mockRejectedValue(new Error('database unavailable'));
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ resolvePrompt }) }));
    const res = mockRes();

    await handlers.resolvePrompt(resolveReq(), res);

    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ message: 'Error resolving prompt' });
    expect(errorSpy).toHaveBeenCalledWith('Error resolving prompt', expect.any(Error));
  });

  it('falls back to 500 for an unlisted error variant such as unsupported_source', async () => {
    const resolvePrompt = jest.fn().mockResolvedValue({
      ok: false,
      error: { type: 'unsupported_source', source: 'native' },
    });
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ resolvePrompt }) }));
    const res = mockRes();

    await handlers.resolvePrompt(resolveReq(), res);

    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ message: 'Error resolving prompt' });
  });

  it('sends sourceUrl for an admin resolving a Langfuse group', async () => {
    const resolvePrompt = jest.fn().mockResolvedValue({
      ok: true,
      value: {
        source: 'langfuse',
        groupId,
        prompt: 'Hi',
        type: 'text',
        version: 3,
        labels: ['production'],
        sourceUrl: 'https://langfuse.test/project/p1/prompts/greeting',
      },
    });
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ resolvePrompt }) }));
    const res = mockRes();

    await handlers.resolvePrompt(
      mockReq({ user: { id: 'admin-1', role: SystemRoles.ADMIN } }),
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({
      sourceUrl: 'https://langfuse.test/project/p1/prompts/greeting',
    });
  });

  it('omits sourceUrl for a non-admin resolving a Langfuse group', async () => {
    const resolvePrompt = jest.fn().mockResolvedValue({
      ok: true,
      value: {
        source: 'langfuse',
        groupId,
        prompt: 'Hi',
        type: 'text',
        version: 3,
        labels: ['production'],
        sourceUrl: 'https://langfuse.test/project/p1/prompts/greeting',
      },
    });
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ resolvePrompt }) }));
    const res = mockRes();

    await handlers.resolvePrompt(mockReq({ user: { id: 'u1', role: SystemRoles.USER } }), res);

    expect(res.statusCode).toBe(200);
    expect((res.body as Record<string, unknown>).sourceUrl).toBeUndefined();
  });
});

describe('createPromptHandlers listRevisions', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function revisionsReq(): PromptRequest {
    return mockReq({ params: { groupId } });
  }

  it('lists revisions and calls the service without filters or a selection', async () => {
    const listed = {
      source: 'native' as const,
      groupId,
      revisions: [{ source: 'native' as const, promptId, version: 1, isProduction: true }],
    };
    const listRevisions = jest.fn().mockResolvedValue({ ok: true, value: listed });
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ listRevisions }) }));
    const res = mockRes();

    await handlers.listRevisions(revisionsReq(), res);

    expect(listRevisions).toHaveBeenCalledWith({ groupId, loadedGroup: undefined });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual(listed);
  });

  it('does not increment usage', async () => {
    const incrementPromptGroupUsage = jest.fn();
    const listRevisions = jest.fn().mockResolvedValue({
      ok: true,
      value: { source: 'native', groupId, revisions: [] },
    });
    const handlers = createPromptHandlers(
      makeDeps({ service: makeService({ listRevisions, incrementPromptGroupUsage }) }),
    );
    const res = mockRes();

    await handlers.listRevisions(revisionsReq(), res);

    expect(incrementPromptGroupUsage).not.toHaveBeenCalled();
  });

  it('maps a missing group (unavailable_selection) to 404 not_found', async () => {
    const listRevisions = jest.fn().mockResolvedValue({
      ok: false,
      error: { type: 'unavailable_selection', reason: 'revision' },
    });
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ listRevisions }) }));
    const res = mockRes();

    await handlers.listRevisions(revisionsReq(), res);

    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ code: 'not_found' });
  });

  it('maps source_not_found to 404 with the Langfuse message', async () => {
    const listRevisions = jest.fn().mockResolvedValue({
      ok: false,
      error: { type: 'source_not_found', source: 'langfuse' },
    });
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ listRevisions }) }));
    const res = mockRes();

    await handlers.listRevisions(revisionsReq(), res);

    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ code: 'not_found', message: 'Prompt not found in Langfuse' });
  });

  it('maps unsupported_content to 422 unsupported_type', async () => {
    const listRevisions = jest.fn().mockResolvedValue({
      ok: false,
      error: { type: 'unsupported_content', reason: 'chat_prompt' },
    });
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ listRevisions }) }));
    const res = mockRes();

    await handlers.listRevisions(revisionsReq(), res);

    expect(res.statusCode).toBe(422);
    expect(res.body).toEqual({ code: 'unsupported_type' });
  });

  it.each([
    ['disabled', 404, { code: 'not_available' }],
    ['not_configured', 409, { code: 'not_configured' }],
    ['source_changed', 409, { code: 'source_changed' }],
  ] as const)('maps source_unavailable reason %s to %i %j', async (reason, status, body) => {
    const listRevisions = jest.fn().mockResolvedValue({
      ok: false,
      error: { type: 'source_unavailable', source: 'langfuse', reason },
    });
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ listRevisions }) }));
    const res = mockRes();

    await handlers.listRevisions(revisionsReq(), res);

    expect(res.statusCode).toBe(status);
    expect(res.body).toEqual(body);
  });

  it('falls back to the shared sendResolveRejection default for an unlisted error variant such as unsupported_source', async () => {
    const listRevisions = jest.fn().mockResolvedValue({
      ok: false,
      error: { type: 'unsupported_source', source: 'native' },
    });
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ listRevisions }) }));
    const res = mockRes();

    await handlers.listRevisions(revisionsReq(), res);

    // An unmapped error type falls through to the generic 500.
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ message: 'Error resolving prompt' });
  });

  it('maps a thrown Langfuse timeout to 504', async () => {
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const listRevisions = jest
      .fn()
      .mockRejectedValue(new LangfusePromptRequestError('timeout', 'Langfuse request timed out'));
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ listRevisions }) }));
    const res = mockRes();

    await handlers.listRevisions(revisionsReq(), res);

    expect(res.statusCode).toBe(504);
    expect(res.body).toEqual({ code: 'timeout' });
  });

  it('maps a thrown Langfuse 401 to 502, never 401', async () => {
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const listRevisions = jest
      .fn()
      .mockRejectedValue(
        new LangfusePromptRequestError('unauthorized', 'Langfuse responded with 401', 401),
      );
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ listRevisions }) }));
    const res = mockRes();

    await handlers.listRevisions(revisionsReq(), res);

    expect(res.statusCode).toBe(502);
    expect(res.body).toEqual({ code: 'unauthorized' });
    expect(errorSpy).toHaveBeenCalled();
  });

  it('maps a thrown read PromptStoreError to 404 not_found', async () => {
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const listRevisions = jest
      .fn()
      .mockRejectedValue(new PromptStoreError('read', new Error('db down')));
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ listRevisions }) }));
    const res = mockRes();

    await handlers.listRevisions(revisionsReq(), res);

    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ code: 'not_found' });
  });

  it('returns 500 for an unexpected thrown error', async () => {
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const listRevisions = jest.fn().mockRejectedValue(new Error('database unavailable'));
    const handlers = createPromptHandlers(makeDeps({ service: makeService({ listRevisions }) }));
    const res = mockRes();

    await handlers.listRevisions(revisionsReq(), res);

    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ message: 'Error listing prompt revisions' });
    expect(errorSpy).toHaveBeenCalledWith('Error listing prompt revisions', { type: 'Error' });
  });
});

describe('toResolveResponse', () => {
  const langfuseValue: ResolvedPrompt = {
    source: 'langfuse',
    groupId,
    prompt: 'Hi',
    type: 'text',
    version: 1,
    labels: ['production'],
    sourceUrl: 'https://langfuse.test/project/p1/prompts/greeting',
  };
  const nativeValue: ResolvedPrompt = {
    source: 'native',
    groupId,
    promptId,
    prompt: 'Hi',
    type: 'text',
  };

  it('keeps sourceUrl for an admin', () => {
    expect(toResolveResponse(langfuseValue, { isAdmin: true })).toEqual(langfuseValue);
  });

  it('strips sourceUrl for a non-admin', () => {
    const result = toResolveResponse(langfuseValue, { isAdmin: false });
    expect(result).not.toHaveProperty('sourceUrl');
    expect(result).toEqual({ ...langfuseValue, sourceUrl: undefined });
  });

  it('leaves a native group unaffected either way', () => {
    expect(toResolveResponse(nativeValue, { isAdmin: false })).toEqual(nativeValue);
    expect(toResolveResponse(nativeValue, { isAdmin: true })).toEqual(nativeValue);
  });
});

it('records accepted applications only when enabled and isolates storage failures', async () => {
  const events: string[] = [];
  const handlers = createPromptHandlers(
    makeDeps({
      service: makeService({ incrementPromptGroupUsage: async () => ({ numberOfGenerations: 3 }) }),
      usageKey: 'test',
      recordItemUsage: async ({ kind, itemId }) => {
        events.push(kind + '/' + itemId);
        throw new Error('unavailable');
      },
    }),
  );
  const req = mockReq({ params: { groupId }, config: { interfaceConfig: { usageStats: true } } });
  await handlers.recordPromptUsage(mockReq({ params: { groupId } }), mockRes());
  const res = mockRes();
  await handlers.recordPromptUsage(req, res);
  expect(res.body).toEqual({ numberOfGenerations: 3 });
  expect(events).toEqual([]);
  await new Promise((resolve) => setImmediate(resolve));
  expect(events).toEqual(['prompt/' + groupId]);
});

describe('createPromptGroup request body', () => {
  async function create(group: Record<string, unknown>) {
    const createPromptGroup = jest
      .fn()
      .mockResolvedValue({ prompt: null, group: { _id: groupId, name: 'g' } });
    const service = createPromptService({
      db: { createPromptGroup } as unknown as PromptDatabase,
      grantPermission: jest.fn(),
      getAppConfig: jest.fn(),
    });
    const handlers = createPromptHandlers(makeDeps({ service }));
    const res = mockRes();

    await handlers.createPromptGroup(
      mockReq({ body: { prompt: { prompt: 'x', type: 'text' }, group } }),
      res,
    );

    return { res, createPromptGroup };
  }

  it('writes only the editable group fields', async () => {
    const fields = { name: 'Notes', category: 'code', oneliner: 'Takes notes', command: 'notes' };
    const { res, createPromptGroup } = await create({
      ...fields,
      _id: promptId,
      numberOfGenerations: 5,
      marketplace: { listingId: promptId },
    });

    expect(res.statusCode).toBe(200);
    expect(createPromptGroup.mock.calls[0][0].group).toEqual(fields);
  });

  it.each([
    ['name', { name: 'n'.repeat(256) }],
    ['name', { name: { first: 'n' } }],
    ['oneliner', { name: 'Notes', oneliner: 'o'.repeat(501) }],
    ['category', { name: 'Notes', category: 'c'.repeat(101) }],
    ['command', { name: 'Notes', command: 'Has Space' }],
  ])('answers 400 for a wrong %s without writing', async (_field, group) => {
    const { res, createPromptGroup } = await create(group);

    expect(res.statusCode).toBe(400);
    expect(createPromptGroup).not.toHaveBeenCalled();
  });
});
