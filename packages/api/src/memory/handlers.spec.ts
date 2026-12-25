import { Types } from 'mongoose';
import type {
  MemoryByIdParams,
  SetMemoryByIdParams,
  SetMemoryByIdResult,
} from '@librechat/data-schemas';
import type { FiltersConfig } from 'librechat-data-provider';
import type { Response } from 'express';
import { createMemoryManagementHandlers } from './handlers';
import { projectStoredMemories } from './protection';

const filters: FiltersConfig = {
  memories: {
    pii: {
      fields: ['key'],
      starterPatterns: [],
      customPatterns: [{ id: 'private', label: 'private value', regex: 'private' }],
    },
  },
};

function createResponse(): Response {
  const response = {} as Response;
  response.status = jest.fn(() => response);
  response.json = jest.fn(() => response);
  return response;
}

type HandlerRequest = Parameters<
  ReturnType<typeof createMemoryManagementHandlers>['updateById']
>[0];

function createRequest(request: Partial<HandlerRequest>): HandlerRequest {
  return Object.assign({} as HandlerRequest, request);
}

describe('createMemoryManagementHandlers', () => {
  const storedId = new Types.ObjectId();
  const userId = new Types.ObjectId();
  const setMemoryById = jest.fn(
    async (_params: SetMemoryByIdParams): Promise<SetMemoryByIdResult> => ({
      ok: true,
      memory: {
        _id: storedId,
        userId,
        key: 'private_key',
        value: 'safe replacement',
        agentId: 'agent-1',
        updated_at: new Date('2026-08-04T00:00:00.000Z'),
      },
    }),
  );
  const deleteMemoryById = jest.fn(async (_params: MemoryByIdParams) => ({ ok: true }));
  const getUserMemories = jest.fn(async () => [
    {
      _id: storedId,
      userId,
      key: 'private_key',
      value: 'existing value',
      tokenCount: 10,
      agentId: 'agent-1',
      updated_at: new Date('2026-08-04T00:00:00.000Z'),
    },
  ]);
  const countTokens = jest.fn(() => 2);
  const handlers = createMemoryManagementHandlers({
    getUserMemories,
    setMemoryById,
    deleteMemoryById,
    countTokens,
    projectStoredMemories,
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('updates through the opaque id without requiring or returning the stored key', async () => {
    const response = createResponse();
    const request = createRequest({
      params: { id: storedId.toString() },
      query: { agentId: ' agent-1 ' },
      body: { value: 'safe replacement' },
      user: { id: userId.toString() },
      config: { filters, memory: { charLimit: 100 } },
    });

    await handlers.updateById(request, response);

    expect(setMemoryById).toHaveBeenCalledWith({
      userId: userId.toString(),
      id: storedId.toString(),
      key: undefined,
      value: 'safe replacement',
      tokenCount: 2,
      agentId: 'agent-1',
    });
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledWith({
      updated: true,
      memory: expect.objectContaining({
        _id: storedId,
        key: '',
        value: 'safe replacement',
        contentFilterBlocked: true,
      }),
    });
    expect(JSON.stringify(jest.mocked(response.json).mock.calls)).not.toContain('private_key');
  });

  it('blocks a submitted replacement key before calling the model method', async () => {
    const response = createResponse();
    const request = createRequest({
      params: { id: storedId.toString() },
      query: {},
      body: { key: 'private_replacement', value: 'safe replacement' },
      user: { id: userId.toString() },
      config: { filters },
    });

    await handlers.updateById(request, response);

    expect(setMemoryById).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'content_filter_block', source: 'memory', field: 'key' }),
    );
    expect(JSON.stringify(jest.mocked(response.json).mock.calls)).not.toContain(
      'private_replacement',
    );
  });

  it('does not expose the stored key when response projection fails', async () => {
    const response = createResponse();
    const request = createRequest({
      params: { id: storedId.toString() },
      query: {},
      body: { value: 'safe replacement' },
      user: { id: userId.toString() },
      config: { filters },
    });
    const failingHandlers = createMemoryManagementHandlers({
      getUserMemories,
      setMemoryById,
      deleteMemoryById,
      countTokens,
      projectStoredMemories: () => {
        throw new Error('projection failed for private_key');
      },
    });

    await failingHandlers.updateById(request, response);

    expect(response.status).toHaveBeenCalledWith(500);
    expect(response.json).toHaveBeenCalledWith({ error: 'Failed to update memory.' });
    expect(JSON.stringify(jest.mocked(response.json).mock.calls)).not.toContain('private_key');
  });

  it('deletes through the opaque id with owner and partition inputs', async () => {
    const response = createResponse();
    const request = createRequest({
      params: { id: storedId.toString() },
      query: { agentId: 'agent-1' },
      body: {},
      user: { id: userId.toString() },
    });

    await handlers.deleteById(request, response);

    expect(deleteMemoryById).toHaveBeenCalledWith({
      userId: userId.toString(),
      id: storedId.toString(),
      agentId: 'agent-1',
    });
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledWith({ deleted: true });
  });

  it('accepts a replacement key containing digits and rejects invalid characters', async () => {
    const validResponse = createResponse();
    const validRequest = createRequest({
      params: { id: storedId.toString() },
      query: {},
      body: { key: 'pull_request_feature_final_status_v2', value: 'safe replacement' },
      user: { id: userId.toString() },
    });

    await handlers.updateById(validRequest, validResponse);

    expect(setMemoryById).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'pull_request_feature_final_status_v2',
        value: 'safe replacement',
      }),
    );
    expect(validResponse.status).toHaveBeenCalledWith(200);

    jest.clearAllMocks();
    const invalidResponse = createResponse();
    const invalidRequest = createRequest({
      params: { id: storedId.toString() },
      query: {},
      body: { key: 'Invalid-Key!', value: 'safe replacement' },
      user: { id: userId.toString() },
    });

    await handlers.updateById(invalidRequest, invalidResponse);

    expect(setMemoryById).not.toHaveBeenCalled();
    expect(invalidResponse.status).toHaveBeenCalledWith(400);
    expect(invalidResponse.json).toHaveBeenCalledWith({
      error: 'Key must only contain lowercase letters, numbers, and underscores.',
    });
  });

  it('enforces tokenLimit on updateById in the memory partition while allowing edits that shrink it', async () => {
    const otherId = new Types.ObjectId();
    getUserMemories.mockResolvedValue([
      {
        _id: storedId,
        userId,
        key: 'first_key',
        value: 'old',
        tokenCount: 60,
        agentId: 'agent-1',
        updated_at: new Date('2026-08-04T00:00:00.000Z'),
      },
      {
        _id: otherId,
        userId,
        key: 'second_key',
        value: 'other',
        tokenCount: 70,
        agentId: 'agent-1',
        updated_at: new Date('2026-08-04T00:00:00.000Z'),
      },
    ]);

    // Growing a memory while already over limit (130 > 100) is rejected with the create error.
    countTokens.mockReturnValueOnce(80);
    const overRes = createResponse();
    await handlers.updateById(
      createRequest({
        params: { id: storedId.toString() },
        query: { agentId: 'agent-1' },
        body: { value: 'longer text' },
        user: { id: userId.toString() },
        config: { memory: { tokenLimit: 100 } },
      }),
      overRes,
    );
    expect(overRes.status).toHaveBeenCalledWith(400);
    expect(overRes.json).toHaveBeenCalledWith({
      error: 'Adding this memory would exceed the token limit of 100. Current usage: 130 tokens.',
    });
    expect(setMemoryById).not.toHaveBeenCalled();

    // Same-size edit (60 -> 60, e.g. rename) and shrinking (60 -> 40) are allowed even when over limit.
    countTokens.mockReturnValueOnce(60);
    const sameSizeRes = createResponse();
    await handlers.updateById(
      createRequest({
        params: { id: storedId.toString() },
        query: { agentId: 'agent-1' },
        body: { key: 'renamed_key', value: 'old' },
        user: { id: userId.toString() },
        config: { memory: { tokenLimit: 100 } },
      }),
      sameSizeRes,
    );
    expect(sameSizeRes.status).toHaveBeenCalledWith(200);

    countTokens.mockReturnValueOnce(40);
    const shrinkRes = createResponse();
    await handlers.updateById(
      createRequest({
        params: { id: storedId.toString() },
        query: { agentId: 'agent-1' },
        body: { value: 'shorter' },
        user: { id: userId.toString() },
        config: { memory: { tokenLimit: 100 } },
      }),
      shrinkRes,
    );
    expect(shrinkRes.status).toHaveBeenCalledWith(200);
    expect(setMemoryById).toHaveBeenCalledWith(
      expect.objectContaining({
        id: storedId.toString(),
        agentId: 'agent-1',
        tokenCount: 40,
      }),
    );
  });
});
