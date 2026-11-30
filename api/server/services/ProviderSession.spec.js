jest.mock('@librechat/data-schemas', () => ({
  DEFAULT_SESSION_EXPIRY: 900000,
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('~/strategies/openidStrategy', () => ({ getOpenIdConfig: jest.fn() }));
jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/server/services/AuthService', () => ({ storeOpenIDSession: jest.fn() }));
jest.mock('~/models', () => ({
  establishProviderSession: jest.fn(),
  authorizeProviderSession: jest.fn(),
  revokeProviderSession: jest.fn(),
}));

describe('ProviderSession wiring', () => {
  beforeEach(() => {
    jest.resetModules();
  });

  it('wires establish, authorize, and getMode to the database methods', async () => {
    const { getAppConfig } = require('~/server/services/Config');
    const { establishProviderSession, authorizeProviderSession } = require('~/models');
    getAppConfig.mockResolvedValue({
      registration: { openidBackchannelLogout: { mode: 'enforce' } },
    });
    establishProviderSession.mockResolvedValue({ ok: true });
    authorizeProviderSession.mockResolvedValue({ ok: true });
    const { getProviderSessionAuthorizer } = require('./ProviderSession');
    const authorizer = getProviderSessionAuthorizer();

    expect(await authorizer.getMode()).toBe('enforce');

    const ref = { issuer: 'https://idp.example.com', clientId: 'librechat', sid: 'sid-1' };
    const expiresAt = new Date(Date.now() + 60_000);
    await authorizer.establish({ ref, expiresAt, callbackIssuedAt: new Date() });
    expect(establishProviderSession).toHaveBeenCalled();

    await authorizer.authorize({ ref, expiresAt });
    expect(authorizeProviderSession).toHaveBeenCalled();

    expect(getProviderSessionAuthorizer()).toBe(authorizer);
  });

  it('is off by default when registration has no openidBackchannelLogout config', async () => {
    const { getAppConfig } = require('~/server/services/Config');
    getAppConfig.mockResolvedValue({ registration: {} });
    const { getProviderSessionAuthorizer } = require('./ProviderSession');

    expect(await getProviderSessionAuthorizer().getMode()).toBe('off');
  });

  it('reports OpenID as configured from OPENID_CLIENT_ID alone', () => {
    const original = process.env.OPENID_CLIENT_ID;
    try {
      delete process.env.OPENID_CLIENT_ID;
      const { isOpenIdConfigured } = require('./ProviderSession');
      expect(isOpenIdConfigured()).toBe(false);
      process.env.OPENID_CLIENT_ID = 'librechat';
      expect(isOpenIdConfigured()).toBe(true);
    } finally {
      if (original === undefined) {
        delete process.env.OPENID_CLIENT_ID;
      } else {
        process.env.OPENID_CLIENT_ID = original;
      }
    }
  });

  it('binds persistOAuthAdminBinding to AuthService.storeOpenIDSession', async () => {
    const { getAppConfig } = require('~/server/services/Config');
    const { storeOpenIDSession } = require('~/server/services/AuthService');
    getAppConfig.mockResolvedValue({
      registration: { openidBackchannelLogout: { mode: 'record' } },
    });
    const { persistOAuthAdminBinding } = require('./ProviderSession');
    const providerSession = {
      issuer: 'https://idp.example.com',
      clientId: 'librechat',
      sid: 'sid-1',
    };

    await persistOAuthAdminBinding({
      provider: 'openid',
      refreshToken: 'refresh-1',
      userId: 'user-1',
      tenantId: undefined,
      providerSession,
    });

    expect(storeOpenIDSession).toHaveBeenCalledWith('user-1', 'refresh-1', undefined, undefined, {
      providerSession,
    });
  });
});
