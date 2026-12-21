const mockService = {
  resolve: jest.fn(),
  describeSchedule: jest.fn(),
  enroll: jest.fn(),
  revoke: jest.fn(),
  purgeSchedule: jest.fn(),
  listEnrolled: jest.fn(),
};
const mockCreateService = jest.fn(() => mockService);
const mockFindUser = jest.fn();
const mockTokenFind = jest.fn(() => ({ lean: jest.fn() }));
const mockIsLiveAccessTokenValid = jest.fn(() => true);

jest.mock('@librechat/api', () => {
  class OboTokenResolutionError extends Error {
    constructor(reason, message, retryable = false) {
      super(message);
      this.reason = reason;
      this.retryable = retryable;
    }
  }
  return {
    createScheduledOboService: (...args) => mockCreateService(...args),
    OboTokenResolutionError,
    getSafeErrorMetadata: (error) => ({ name: error?.name }),
  };
});
jest.mock('openid-client', () => ({ genericGrantRequest: jest.fn() }));
jest.mock('mongoose', () => ({
  models: { Token: { find: (...args) => mockTokenFind(...args) } },
}));
jest.mock('librechat-data-provider', () => ({ CacheKeys: { FLOWS: 'flows' } }));
jest.mock('@librechat/data-schemas', () => ({ logger: { warn: jest.fn() } }));
jest.mock('~/config', () => ({
  getMCPServersRegistry: jest.fn(() => ({})),
  getFlowStateManager: jest.fn(() => ({})),
}));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/server/controllers/ModelController', () => ({ getModelsConfig: jest.fn() }));
jest.mock('~/server/services/OpenIDSessionRefresh', () => ({
  isLiveAccessTokenValid: (...args) => mockIsLiveAccessTokenValid(...args),
}));
jest.mock('~/strategies/openidStrategy', () => ({ getOpenIdConfig: jest.fn() }));
jest.mock('./access', () => ({ resolveAgentFireAccess: jest.fn() }));
jest.mock('~/server/services/OboPolicyService', () => ({ createOboTrustChecker: jest.fn() }));
jest.mock('~/cache', () => ({ getLogStores: jest.fn() }));
jest.mock('~/models', () => ({
  findUser: (...args) => mockFindUser(...args),
  getScheduleById: jest.fn(),
  isAgentTriggerPrincipalActive: jest.fn(),
  findToken: jest.fn(),
  createToken: jest.fn(),
  updateToken: jest.fn(),
  deleteTokens: jest.fn(),
  findPluginAuthsByKeys: jest.fn(),
  getRoleByName: jest.fn(),
  getAgentGraphNodes: jest.fn(),
  resolveAgentGraphAccess: jest.fn(),
}));

const { OboTokenResolutionError } = require('@librechat/api');
const obo = require('./obo');

const user = {
  id: 'owner',
  openidId: 'subject',
  openidIssuer: 'https://idp.example.test',
  tenantId: undefined,
};
const liveSession = {
  appUserId: 'owner',
  openidSubject: 'subject',
  openidIssuer: 'https://idp.example.test',
  tenantId: undefined,
  accessToken: 'live-access-token',
};
const req = (overrides = {}) => ({
  user: { id: 'owner' },
  params: { id: 'schedule-1', server: 'Graph' },
  body: { expectedScopes: 'api://graph/.default', expectedBinding: 'a'.repeat(64) },
  session: { openidTokens: { ...liveSession } },
  ...overrides,
});
const res = () => {
  const result = { status: jest.fn(), json: jest.fn(), end: jest.fn() };
  result.status.mockReturnValue(result);
  return result;
};

describe('scheduled OBO service host', () => {
  beforeEach(() => {
    for (const fn of Object.values(mockService)) fn.mockReset();
    mockFindUser.mockReset();
    mockFindUser.mockResolvedValue({ ...user });
    mockIsLiveAccessTokenValid.mockReset();
    mockIsLiveAccessTokenValid.mockReturnValue(true);
  });

  it('delegates resolver and schedule endpoints to the typed service', async () => {
    mockService.resolve.mockResolvedValue('provider');
    mockService.describeSchedule.mockResolvedValue([{ server: 'Graph' }]);
    await expect(obo.resolve(user, {})).resolves.toBe('provider');

    const response = res();
    await obo.describeFromRequest(req(), response);
    expect(mockService.describeSchedule).toHaveBeenCalledWith('owner', 'schedule-1');
    expect(response.json).toHaveBeenCalledWith({ targets: [{ server: 'Graph' }] });
  });

  it('enrolls only with a live OpenID session matching the stored user identity', async () => {
    const response = res();
    await obo.enrollFromRequest(req(), response);
    expect(mockService.enroll).toHaveBeenCalledWith(
      'owner',
      'schedule-1',
      'Graph',
      'live-access-token',
      'api://graph/.default',
      'a'.repeat(64),
    );
    expect(response.status).toHaveBeenCalledWith(204);

    mockService.enroll.mockClear();
    const mismatched = res();
    await obo.enrollFromRequest(
      req({ session: { openidTokens: { ...liveSession, openidSubject: 'someone-else' } } }),
      mismatched,
    );
    expect(mockService.enroll).not.toHaveBeenCalled();
    expect(mismatched.status).toHaveBeenCalledWith(401);
  });

  it('rejects enrollment when the live session token is expired', async () => {
    mockIsLiveAccessTokenValid.mockReturnValue(false);
    const response = res();
    await obo.enrollFromRequest(req(), response);
    expect(response.status).toHaveBeenCalledWith(401);
    expect(mockService.enroll).not.toHaveBeenCalled();
  });

  it('maps permanent authorization failures to 400 and transient failures to 503', async () => {
    mockService.revoke.mockRejectedValueOnce(
      new OboTokenResolutionError('missing_upstream_provider', 'none', false),
    );
    const permanent = res();
    await obo.revokeFromRequest(req(), permanent);
    expect(permanent.status).toHaveBeenCalledWith(400);

    mockService.enroll.mockRejectedValueOnce(
      new OboTokenResolutionError('session_refresh_failed', 'temporary', true),
    );
    const transient = res();
    await obo.enrollFromRequest(req(), transient);
    expect(transient.status).toHaveBeenCalledWith(503);
  });

  it('purges grants for a deleted schedule and keeps cleanup failures non-fatal', async () => {
    mockService.purgeSchedule.mockRejectedValueOnce(new Error('store down'));
    await expect(obo.purgeSchedule('owner', 'schedule-1')).resolves.toBeUndefined();
    expect(mockService.purgeSchedule).toHaveBeenCalledWith('owner', 'schedule-1');
  });

  it('provides user-scoped token listing to the service', async () => {
    let freshObo;
    jest.isolateModules(() => {
      freshObo = require('./obo');
    });
    await freshObo.resolve(user, {});
    const deps = mockCreateService.mock.calls.at(-1)[0];
    await deps.tokens.listTokens({ userId: 'owner', type: 'scheduled_obo' });
    expect(mockTokenFind).toHaveBeenCalledWith({ userId: 'owner', type: 'scheduled_obo' });
  });
});
