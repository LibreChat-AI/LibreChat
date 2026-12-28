const mockAuthenticate = jest.fn();
const mockTenantContextMiddleware = jest.fn((_req, _res, next) => next());
const mockIsTwoFactorEnrollmentRequired = jest.fn(() => false);
const mockClearCloudFrontCookies = jest.fn();

jest.mock('passport', () => ({
  _strategy: jest.fn(() => undefined),
  authenticate: (...args) => mockAuthenticate(...args),
}));

jest.mock('@librechat/api', () => ({
  continueAfterOptionalAuth: jest.requireActual('@librechat/api').continueAfterOptionalAuth,
  isEnabled: jest.fn(() => false),
  clearCloudFrontCookies: (...args) => mockClearCloudFrontCookies(...args),
  isTwoFactorEnrollmentRequired: (...args) => mockIsTwoFactorEnrollmentRequired(...args),
  tenantContextMiddleware: (...args) => mockTenantContextMiddleware(...args),
}));

jest.mock('~/cache/accountBan', () => async (id) => {
  if (id === 'unavailable') throw new Error('unavailable');
  return id === 'blocked';
});

const optionalJwtAuth = require('./optionalJwtAuth');

const run = async (user) => {
  const req = { headers: {}, _mockUser: user };
  const res = {};
  const next = jest.fn();
  await optionalJwtAuth(req, res, next);
  return { req, res, next };
};

describe('optionalJwtAuth', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsTwoFactorEnrollmentRequired.mockReturnValue(false);
    mockAuthenticate.mockImplementation((_strategy, _options, callback) => {
      return (req) => callback(null, req._mockUser ?? false);
    });
  });

  it('establishes authenticated context when enrollment is not required', async () => {
    const user = { id: 'viewer-1', provider: 'local', twoFactorEnabled: true };

    const { req, next } = await run(user);

    expect(req.user).toBe(user);
    expect(req.authStrategy).toBe('jwt');
    expect(mockTenantContextMiddleware).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('treats a viewer with incomplete required enrollment as unauthenticated', async () => {
    const user = { id: 'viewer-required', provider: 'local', twoFactorEnabled: false };
    mockIsTwoFactorEnrollmentRequired.mockReturnValue(true);

    const { req, res, next } = await run(user);

    expect(req.user).toBeUndefined();
    expect(req.authStrategy).toBeUndefined();
    expect(mockClearCloudFrontCookies).toHaveBeenCalledWith(res, {
      userId: 'viewer-required',
      tenantId: undefined,
      storageRegion: undefined,
    });
    expect(mockTenantContextMiddleware).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('continues as a visitor for a blocked viewer', async () => {
    const { req } = await run({ id: 'blocked', tenantId: 'private' });
    expect(req.user).toBeUndefined();
    expect(req.authStrategy).toBeUndefined();
  });

  it('keeps CDN cookies and uses the visitor view when account state is unavailable', async () => {
    const { req } = await run({ id: 'unavailable' });
    expect(req.user).toBeUndefined();
    expect(mockClearCloudFrontCookies).not.toHaveBeenCalled();
  });

  it('continues anonymously when authentication does not resolve a user', async () => {
    const { req, next } = await run(undefined);

    expect(req.user).toBeUndefined();
    expect(mockTenantContextMiddleware).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });
});
