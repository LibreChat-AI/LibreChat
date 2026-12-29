/** The background Responses host frees and hands over the same run slots the routes admit. */
const mockGate = {
  transfer: jest.fn(async () => undefined),
  release: jest.fn(async () => undefined),
};
const mockHost = jest.fn(() => ({}));

jest.mock('@librechat/api', () => ({
  createOwnerTextFactory: () => () => undefined,
  createInteractiveResponsesHost: mockHost,
  createProcessPresence: () => ({ onGone: jest.fn() }),
  createLostKeyRunEnder: jest.fn(),
  createBindingAuthority: (authorize) => authorize,
  createAgentTriggerProducerBinding: () => ({ enqueue: jest.fn(), isReady: jest.fn() }),
  getRemoteAgentPermissions: jest.fn(),
}));
jest.mock('@librechat/data-schemas', () => ({
  createResponseStorage: jest.fn(() => ({})),
  logger: { error: jest.fn() },
}));
jest.mock('~/server/middleware/limiters/messageLimiters', () => ({
  agentRunConcurrency: mockGate,
}));
jest.mock('~/server/services/PermissionService', () => ({ getEffectivePermissions: jest.fn() }));
jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/server/services/Agents/balance', () => ({}));
jest.mock('~/server/services/Agents/host', () => ({ handOverWorker: jest.fn() }));
jest.mock('~/models', () => ({}));

require('../Responses');

describe('background Responses run slots', () => {
  const [[deps]] = mockHost.mock.calls;

  it('hands a queued response the admitting request slot through the shared gate', async () => {
    const req = {};

    await deps.runs.transfer(req, 'resp_1');

    expect(mockGate.transfer).toHaveBeenCalledWith(req, 'resp_1');
  });

  it('frees a cancelled response slot through the shared gate', async () => {
    await deps.runs.release('user-1', 'resp_1');

    expect(mockGate.release).toHaveBeenCalledWith('user-1', 'resp_1');
  });
});
