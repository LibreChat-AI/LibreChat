import { RetentionMode } from 'librechat-data-provider';
import { PlaygroundHistoryBusy } from '@librechat/data-schemas';
import type { Response } from 'express';
import { createPlaygroundAuthor, playgroundHandler } from './playground';
import { setPluginHookSource } from '../agents/hooks/source';
import { sendHistoryReadError } from './history';

const state = { revision: null, covered: [], manual: [], shared: [] };
const deps = {
  retentionStore: { stampForcedRetention: jest.fn() },
  lease: {
    acquireResourceLock: jest.fn(),
    renewResourceLock: jest.fn(),
    releaseResourceLock: jest.fn(),
  },
  resolveAuthor: jest.fn(),
  getPlayground: jest.fn().mockResolvedValue(state),
  changePlayground: jest.fn(),
  jobs: { getCleanupBlockingJobIdsForConversations: jest.fn().mockResolvedValue([]) },
  logger: { error: jest.fn() },
};
const response = () => {
  const res = { status: jest.fn(), json: jest.fn(), sendStatus: jest.fn() };
  res.status.mockReturnValue(res);
  return res as unknown as Response;
};
const req = { params: { conversationId: 'conversation' }, user: { id: 'owner' } };

it.each([true, false])(
  'hides the disabled endpoint for write=%s before user data is read',
  async (write) => {
    const res = response();
    await playgroundHandler(write, deps)(req, res);
    expect(res.sendStatus).toHaveBeenCalledWith(404);
    expect(deps.getPlayground).not.toHaveBeenCalled();
    expect(deps.changePlayground).not.toHaveBeenCalled();
  },
);

it('refuses tool and accounting fields before acquiring a lease', async () => {
  const res = response();
  await playgroundHandler(true, deps)(
    {
      ...req,
      config: { interfaceConfig: { playground: true } },
      body: {
        action: 'insert',
        parentMessageId: 'parent',
        role: 'assistant',
        text: 'Manual text',
        requestId: '78ebd2a3-b7cd-45fd-b5b9-ba3ddbd629cc',
        revision: null,
        tool_calls: [],
        tokenCount: 123,
      },
    },
    res,
  );
  expect(res.sendStatus).toHaveBeenCalledWith(400);
  expect(deps.changePlayground).not.toHaveBeenCalled();
});

it('stores nothing of a message that a plugin refuses', async () => {
  setPluginHookSource({
    hasHooks: () => true,
    register: () => 0,
    submissionPlugins: () => ({ limitMs: 5_000, unanswered: [], onGuardFailure: undefined }),
    checkSubmission: async () => ({
      ok: false,
      code: 'prompt_refused',
      plugin: 'Guard',
      reason: 'No.',
    }),
  });
  const res = response();
  await playgroundHandler(true, deps)(
    {
      ...req,
      config: { interfaceConfig: { playground: true } },
      body: {
        action: 'insert',
        parentMessageId: 'parent',
        role: 'user',
        text: 'Manual text',
        requestId: '78ebd2a3-b7cd-45fd-b5b9-ba3ddbd629cc',
        revision: null,
      },
    },
    res,
  );
  setPluginHookSource(undefined);
  expect(res.status).toHaveBeenCalledWith(400);
  expect(res.json).toHaveBeenCalledWith(
    expect.objectContaining({ code: 'plugin_refused', plugin: 'Guard', reason: 'No.' }),
  );
  expect(deps.lease.acquireResourceLock).not.toHaveBeenCalled();
  expect(deps.changePlayground).not.toHaveBeenCalled();
});

it('rejects role correction before acquiring a lease', async () => {
  const res = response();
  await playgroundHandler(true, deps)(
    {
      ...req,
      config: { interfaceConfig: { playground: true } },
      body: {
        action: 'correct',
        messageId: 'target',
        requestId: '78ebd2a3-b7cd-45fd-b5b9-ba3ddbd629cc',
        revision: null,
        role: 'user',
        text: 'Manual text',
      },
    },
    res,
  );
  expect(res.sendStatus).toHaveBeenCalledWith(400);
  expect(deps.lease.acquireResourceLock).not.toHaveBeenCalled();
});

it('returns a busy reason for a running conversation', async () => {
  deps.jobs.getCleanupBlockingJobIdsForConversations.mockResolvedValueOnce(['job']);
  const res = response();
  await playgroundHandler(false, deps)(
    { ...req, config: { interfaceConfig: { playground: true } } },
    res,
  );
  expect(res.json).toHaveBeenCalledWith({ ...state, reason: 'conversation_busy' });
});

it('returns a retryable conflict when a read repeatedly crosses publication', () => {
  const res = response();
  sendHistoryReadError(res, new PlaygroundHistoryBusy(), deps.logger);
  expect(res.status).toHaveBeenCalledWith(409);
  expect(res.json).toHaveBeenCalledWith({ code: 'conversation_busy' });
});

it('keeps unexpected read diagnostics out of the response', () => {
  const res = response();
  sendHistoryReadError(res, new Error('private history'), deps.logger);
  expect(res.status).toHaveBeenCalledWith(500);
  expect(res.json).toHaveBeenCalledWith({ error: 'Internal server error' });
});

it('hands the edit a forced retention stamp with the deadline it staged', async () => {
  const proposed = new Date();
  deps.lease.acquireResourceLock.mockResolvedValue(true);
  deps.lease.renewResourceLock.mockResolvedValue(true);
  deps.lease.releaseResourceLock.mockResolvedValue(true);
  deps.retentionStore.stampForcedRetention.mockResolvedValue(new Date());
  deps.changePlayground.mockImplementationOnce(async (_scope, _change, _count, _fence, retain) => {
    await retain(proposed);
    expect(deps.retentionStore.stampForcedRetention).toHaveBeenCalledWith(
      {
        userId: 'owner',
        interfaceConfig: { playground: true, retentionMode: RetentionMode.EPHEMERAL },
      },
      { conversationId: 'conversation', messageIds: ['target'] },
      proposed,
    );
    return { messageId: 'manual' };
  });
  const res = response();
  await playgroundHandler(true, deps)(
    {
      ...req,
      config: { interfaceConfig: { playground: true, retentionMode: RetentionMode.EPHEMERAL } },
      body: {
        action: 'insert',
        parentMessageId: 'target',
        requestId: '78ebd2a3-b7cd-45fd-b5b9-ba3ddbd629cc',
        revision: null,
        role: 'user',
        text: 'Manual text',
      },
    },
    res,
  );
  expect(res.json).toHaveBeenCalledWith({ messageId: 'manual' });
  expect(deps.changePlayground.mock.lastCall?.at(-1)).toEqual({
    playground: true,
    retentionMode: RetentionMode.EPHEMERAL,
  });
  deps.retentionStore.stampForcedRetention.mockClear();
});

it('derives identity from configured models or a viewable agent and rejects retired endpoints', async () => {
  const sources = {
    checkAccess: jest.fn().mockResolvedValue(true),
    getRoleByName: jest.fn(),
    getEndpointsConfig: jest
      .fn()
      .mockResolvedValue({ agents: {}, openAI: { modelDisplayLabel: 'Trail' }, assistants: {} }),
    getModelsConfig: jest.fn().mockResolvedValue({ openAI: ['model-a'] }),
    getAgentWithVersionCount: jest.fn().mockResolvedValue({
      _id: 'internal',
      name: 'Trail Desk',
      avatar: { filepath: '/images/trail.png' },
    }),
    checkPermission: jest.fn().mockResolvedValue(false),
  };
  const author = createPlaygroundAuthor(sources);
  expect(await author(req, { endpoint: 'assistants', model: 'asst_1' })).toBeNull();
  expect(await author(req, { endpoint: 'openAI', model: 'unavailable' })).toBeNull();
  expect(await author(req, { endpoint: 'openAI', model: 'model-a' })).toMatchObject({
    model: 'model-a',
    sender: 'Trail',
  });
  const preset = {
    name: 'hiking',
    label: 'Hiking',
    preset: { endpoint: 'openAI', model: 'model-b' },
  };
  expect(
    await author(
      { ...req, config: { modelSpecs: { enforce: false, list: [preset] } } },
      { endpoint: 'openAI', model: 'model-a', spec: 'hiking' },
    ),
  ).toBeNull();
  expect(await author(req, { endpoint: 'agents', model: 'agent_trail' })).toBeNull();
  sources.checkPermission.mockResolvedValue(true);
  expect(await author(req, { endpoint: 'agents', model: 'agent_trail' })).toEqual({
    endpoint: 'agents',
    model: 'agent_trail',
    sender: 'Trail Desk',
    iconURL: '/images/trail.png',
  });
});
