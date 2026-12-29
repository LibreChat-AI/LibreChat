const mockRecordExpiredScheduleApproval = jest.fn();
const mockCreateSchedulesService = jest.fn(() => ({}));

const mockIsShutdownInProgress = jest.fn(() => false);

jest.mock('@librechat/api', () => ({
  createSchedulesService: (...args) => mockCreateSchedulesService(...args),
  recordExpiredScheduleApproval: (...args) => mockRecordExpiredScheduleApproval(...args),
  isShutdownInProgress: mockIsShutdownInProgress,
}));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/server/services/Agents/triggers', () => ({ enqueueAgentTrigger: jest.fn() }));
jest.mock('./mcp', () => jest.fn());
jest.mock('./access', () => ({ resolveAgentFireAccess: jest.fn() }));
jest.mock('~/models', () => ({
  isAgentTriggerPrincipalActive: jest.fn(),
  findScheduleOwner: jest.fn(),
  initializeNullBalance: jest.fn(),
}));

const { recordExpiredScheduleApproval } = require('./index');

describe('recordExpiredScheduleApproval', () => {
  beforeEach(() => {
    mockRecordExpiredScheduleApproval.mockReset().mockResolvedValue(undefined);
  });

  it('passes the expiry winner snapshot to the schedule service', async () => {
    const snapshot = {
      createdAt: 1000,
      conversationId: 'conversation-1',
      scheduleId: 'schedule-1',
      scheduledFor: '2026-08-17T12:00:00.000Z',
      providerExecutionId: 'provider-1',
      status: 'aborted',
    };
    await recordExpiredScheduleApproval('conversation-1', snapshot);
    expect(mockRecordExpiredScheduleApproval).toHaveBeenCalledWith(
      'conversation-1',
      snapshot,
      expect.any(Function),
    );
  });
});

describe('schedule owner lookup', () => {
  it('selects the terms acceptance flag the fire-time terms check reads', async () => {
    const methods = require('~/models');
    const owner = { _id: 'user-1', termsAccepted: false };
    methods.findScheduleOwner.mockResolvedValue(owner);
    mockRecordExpiredScheduleApproval.mockImplementationOnce(async (_id, _job, getService) => {
      getService();
    });
    let facade;
    jest.isolateModules(() => {
      facade = require('./index');
    });

    // The facade builds the service on first use and hands it the host adapters.
    await facade.recordExpiredScheduleApproval('conversation-1', {
      createdAt: 1000,
      scheduleId: 'schedule-1',
      scheduledFor: '2026-08-17T12:00:00.000Z',
    });
    const { findUserById } = mockCreateSchedulesService.mock.calls.at(-1)[0];
    await expect(findUserById('user-1')).resolves.toEqual(owner);
    expect(methods.findScheduleOwner).toHaveBeenCalledWith('user-1');
    expect(mockCreateSchedulesService.mock.calls.at(-1)[0].initializeNullBalance).toBe(
      methods.initializeNullBalance,
    );
    expect(mockCreateSchedulesService.mock.calls.at(-1)[0].isShuttingDown).toBe(
      mockIsShutdownInProgress,
    );
  });
});

describe('deferErasure', () => {
  it.each([
    ['erases at once', false],
    ['leaves deleted schedules to another process', true],
  ])('%s', (_name, deferred) => {
    mockCreateSchedulesService.mockClear();
    mockRecordExpiredScheduleApproval.mockImplementationOnce((_id, _job, getService) => {
      getService();
    });
    jest.isolateModules(() => {
      const facade = require('./index');
      if (deferred) facade.deferErasure();
      facade.recordExpiredScheduleApproval('conversation-1', {});
    });

    expect(mockCreateSchedulesService).toHaveBeenCalledWith(
      expect.objectContaining({ erasureDeferred: deferred }),
    );
  });
});
