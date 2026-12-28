// --- Mocks ---
jest.mock('@librechat/data-schemas', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    error: jest.fn(),
  },
  tenantStorage: { run: (_store, fn) => fn() },
  getTenantId: jest.fn(() => undefined),
}));

jest.mock('@librechat/api', () => ({
  checkStoredAccountBan: jest.requireActual('@librechat/api').checkStoredAccountBan,
  finishLdapLogin: jest.requireActual('@librechat/api').finishLdapLogin,
  findLdapUser: jest.requireActual('@librechat/api').findLdapUser,
  createLdapVerify: jest.requireActual('@librechat/api').createLdapVerify,
  provisionLdapUser: jest.requireActual('@librechat/api').provisionLdapUser,
  enableLdapUpgrade: jest.requireActual('@librechat/api').enableLdapUpgrade,
  shouldVerifyLdapCertificate: jest.requireActual('@librechat/api').shouldVerifyLdapCertificate,
  isEnabled: jest.fn(() => false),
  isEmailDomainAllowed: jest.fn(() => true),
  getBalanceConfig: jest.fn(() => ({ enabled: false })),
  resolveAppConfigForUser: jest.fn(async (_getAppConfig, _user) => ({})),
  resolvePreAuthAppConfig: jest.requireActual('@librechat/api').resolvePreAuthAppConfig,
}));

jest.mock('~/models', () => ({
  findUser: jest.fn(),
  createUserIfAbsent: jest.fn(),
  updateProviderUser: jest.fn(),
  countUsersForBootstrap: jest.fn(),
  withUserBootstrapLock: (operation) => operation(jest.fn().mockResolvedValue(undefined)),
  findBalanceByUser: jest.fn(),
}));

jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn().mockResolvedValue({}),
}));

// Mock passport-ldapauth to capture verify callback
let verifyCallback;
jest.mock('passport-ldapauth', () => {
  return jest.fn().mockImplementation((options, verify) => {
    verifyCallback = verify;
    return { name: 'ldap', options, verify };
  });
});

const { ErrorTypes } = require('librechat-data-provider');
const { isEnabled, isEmailDomainAllowed, resolveAppConfigForUser } = require('@librechat/api');
const {
  findUser,
  updateProviderUser: updateUser,
  countUsersForBootstrap,
  createUserIfAbsent,
} = require('~/models');
const { getAppConfig } = require('~/server/services/Config');

// Helper to call the verify callback and wrap in a Promise for convenience
const callVerify = (userinfo) =>
  new Promise((resolve, reject) => {
    verifyCallback(userinfo, (err, user, info) => {
      if (err) return reject(err);
      resolve({ user, info });
    });
  });

describe('ldapStrategy', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    // minimal required env for ldapStrategy module to export
    process.env.LDAP_URL = 'ldap://example.com';
    process.env.LDAP_USER_SEARCH_BASE = 'ou=users,dc=example,dc=com';

    // Unset optional envs to exercise defaults
    delete process.env.LDAP_CA_CERT_PATH;
    delete process.env.LDAP_FULL_NAME;
    delete process.env.LDAP_ID;
    delete process.env.LDAP_USERNAME;
    delete process.env.LDAP_EMAIL;
    delete process.env.LDAP_TLS_REJECT_UNAUTHORIZED;
    delete process.env.LDAP_STARTTLS;

    // Default model/domain mocks
    findUser.mockReset().mockResolvedValue(null);
    createUserIfAbsent
      .mockReset()
      .mockImplementation(async (data) => ({ ok: true, value: { _id: 'newUserId', ...data } }));
    updateUser.mockReset().mockImplementation(async (id, user) => ({ _id: id, ...user }));
    countUsersForBootstrap.mockReset().mockResolvedValue(0);
    isEmailDomainAllowed.mockReset().mockReturnValue(true);
    getAppConfig.mockReset().mockResolvedValue({});
    resolveAppConfigForUser.mockReset().mockResolvedValue({});

    // Ensure requiring the strategy sets up the verify callback
    jest.isolateModules(() => {
      require('./ldapStrategy');
    });
  });

  it.each([
    [undefined, true],
    ['', true],
    ['true', true],
    ['invalid', true],
    [' false ', false],
  ])(
    'configures certificate verification with a custom CA and override %p',
    (override, expected) => {
      process.env.LDAP_URL = 'ldaps://example.com';
      process.env.LDAP_CA_CERT_PATH = __filename;
      if (override !== undefined) process.env.LDAP_TLS_REJECT_UNAUTHORIZED = override;

      let strategy;
      jest.isolateModules(() => {
        strategy = require('./ldapStrategy');
      });

      expect(strategy.options.server.tlsOptions).toEqual({
        rejectUnauthorized: expected,
        ca: [expect.any(Buffer)],
      });
    },
  );

  it('waits for the encrypted connection when StartTLS is on', () => {
    process.env.LDAP_STARTTLS = 'true';
    isEnabled.mockImplementation((value) => value === 'true');
    let strategy;
    jest.isolateModules(() => {
      strategy = require('./ldapStrategy');
    });
    isEnabled.mockImplementation(() => false);

    expect(strategy.options.server.upgrade).toBe(true);
    expect(strategy.options.server).not.toHaveProperty('starttls');
  });

  it('keeps the original fallback only for its owner until mail arrives', async () => {
    const original = {
      _id: 'owner',
      provider: 'ldap',
      ldapId: 'one',
      email: 'undefined@ldap.local',
    };
    findUser.mockImplementation(async ({ ldapId }) => (ldapId === 'one' ? original : null));
    const first = await callVerify({ uid: 'one' });
    const second = await callVerify({ uid: 'two' });
    const changed = await callVerify({ uid: 'one', mail: 'one@example.com' });

    expect(first.user).toMatchObject(original);
    expect(second.user.email).toMatch(/^[a-f0-9]{64}@ldap[.]local$/);
    expect(second.user._id).not.toBe(original._id);
    expect(changed.user).toMatchObject({ _id: original._id, email: 'one@example.com' });
  });

  it('keeps the same account if mail disappears and the username address is taken', async () => {
    findUser.mockResolvedValue({
      _id: 'owner',
      provider: 'ldap',
      ldapId: 'one',
      email: 'old@example.com',
    });
    updateUser.mockRejectedValueOnce(Object.assign(new Error('duplicate'), { code: 11000 }));
    const { user } = await callVerify({ uid: 'one', givenName: 'Alex' });
    expect(user._id).toBe('owner');
    expect(user.email).toMatch(/^[a-f0-9]{64}@ldap[.]local$/);
  });

  it('accepts multiple given names as a scalar username', async () => {
    const { user } = await callVerify({
      uid: 'one',
      mail: 'one@example.com',
      givenName: ['Alice', 'Anne'],
    });

    expect(user.username).toBe('Alice');
  });

  it('uses the first email when LDAP returns multiple emails (array)', async () => {
    const userinfo = {
      uid: 'uid123',
      givenName: 'Alice',
      cn: 'Alice Doe',
      mail: ['first@example.com', 'second@example.com'],
    };

    const { user } = await callVerify(userinfo);

    expect(user.email).toBe('first@example.com');
    expect(createUserIfAbsent).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'ldap',
        ldapId: 'uid123',
        username: 'Alice',
        email: 'first@example.com',
        emailVerified: true,
        name: 'Alice Doe',
      }),
      expect.any(Object),
    );
  });

  it('uses the first id when LDAP returns multiple values', async () => {
    await callVerify({ uid: ['uid123', 'uid456'], mail: 'alice@example.com', cn: 'Alice' });

    expect(findUser).toHaveBeenCalledWith({ ldapId: 'uid123' });
  });

  it.each([
    ['no id attribute', {}],
    ['a blank id', { uid: '   ' }],
    ['an empty list', { uid: [] }],
    ['an empty first value', { uid: ['', 'uid456'] }],
  ])('refuses the login before any lookup when the entry has %s', async (_case, attributes) => {
    findUser.mockResolvedValue({ _id: 'u1', provider: 'ldap', email: 'first@example.com' });

    const { user, info } = await callVerify({ givenName: 'Alice', cn: 'Alice Doe', ...attributes });

    expect(user).toBe(false);
    expect(info).toEqual({ message: ErrorTypes.AUTH_FAILED });
    expect(getAppConfig).not.toHaveBeenCalled();
    expect(findUser).not.toHaveBeenCalled();
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('blocks login if an existing user has a different provider', async () => {
    findUser.mockResolvedValue({ _id: 'u1', email: 'first@example.com', provider: 'google' });

    const userinfo = {
      uid: 'uid123',
      mail: 'first@example.com',
      givenName: 'Alice',
      cn: 'Alice Doe',
    };

    const { user, info } = await callVerify(userinfo);

    expect(user).toBe(false);
    expect(info).toEqual({ message: ErrorTypes.AUTH_FAILED });
    expect(createUserIfAbsent).not.toHaveBeenCalled();
    expect(resolveAppConfigForUser).not.toHaveBeenCalled();
  });

  it('updates an existing ldap user with current LDAP info', async () => {
    const existing = {
      _id: 'u2',
      provider: 'ldap',
      email: 'old@example.com',
      ldapId: 'uid123',
      username: 'olduser',
      name: 'Old Name',
    };
    findUser.mockResolvedValue(existing);

    const userinfo = {
      uid: 'uid123',
      mail: 'new@example.com',
      givenName: 'NewFirst',
      cn: 'NewFirst NewLast',
    };

    const { user } = await callVerify(userinfo);

    expect(createUserIfAbsent).not.toHaveBeenCalled();
    expect(updateUser).toHaveBeenCalledWith(
      'u2',
      expect.objectContaining({
        provider: 'ldap',
        ldapId: 'uid123',
        email: 'new@example.com',
        username: 'NewFirst',
        name: 'NewFirst NewLast',
      }),
    );
    expect(user.email).toBe('new@example.com');
  });

  it('keeps stored fields that change while the login is in progress', async () => {
    let stored = {
      _id: 'u2',
      provider: 'ldap',
      email: 'old@example.com',
      ldapId: 'uid123',
      username: 'olduser',
      name: 'Old Name',
      role: 'ADMIN',
      twoFactorEnabled: false,
    };
    findUser.mockImplementation(async () => ({ ...stored }));
    resolveAppConfigForUser.mockImplementation(async () => {
      stored = { ...stored, role: 'USER', twoFactorEnabled: true };
      return {};
    });
    updateUser.mockImplementation(async (_id, data) => {
      stored = { ...stored, ...data };
      return { ...stored };
    });

    const { user } = await callVerify({
      uid: 'uid123',
      mail: 'new@example.com',
      givenName: 'NewFirst',
      cn: 'NewFirst NewLast',
    });

    expect(stored).toEqual({
      _id: 'u2',
      provider: 'ldap',
      email: 'new@example.com',
      ldapId: 'uid123',
      username: 'NewFirst',
      name: 'NewFirst NewLast',
      role: 'USER',
      twoFactorEnabled: true,
    });
    expect(user).toEqual(stored);
  });

  it('falls back to username@ldap.local when no email attributes are present', async () => {
    const userinfo = {
      uid: 'uid999',
      givenName: 'John',
      cn: 'John Doe',
    };

    const { user } = await callVerify(userinfo);

    expect(user.email).toBe('John@ldap.local');
  });

  it('denies login if email domain is not allowed', async () => {
    isEmailDomainAllowed.mockReturnValue(false);

    const userinfo = {
      uid: 'uid123',
      mail: 'notallowed@blocked.com',
      givenName: 'Alice',
      cn: 'Alice Doe',
    };

    const { user, info } = await callVerify(userinfo);
    expect(user).toBe(false);
    expect(info).toEqual({ message: 'Email domain not allowed' });
  });

  it('passes getAppConfig and found user to resolveAppConfigForUser', async () => {
    const existing = {
      _id: 'u3',
      provider: 'ldap',
      email: 'tenant@example.com',
      ldapId: 'uid-tenant',
      username: 'tenantuser',
      name: 'Tenant User',
      tenantId: 'tenant-a',
      role: 'USER',
    };
    findUser.mockResolvedValue(existing);

    const userinfo = {
      uid: 'uid-tenant',
      mail: 'tenant@example.com',
      givenName: 'Tenant',
      cn: 'Tenant User',
    };

    await callVerify(userinfo);

    expect(resolveAppConfigForUser).toHaveBeenCalledWith(getAppConfig, existing);
  });

  it('checks a new user against the pre-auth config, then the config of the role it is created with', async () => {
    findUser.mockResolvedValue(null);

    const userinfo = {
      uid: 'uid-new',
      mail: 'newuser@example.com',
      givenName: 'New',
      cn: 'New User',
    };

    await callVerify(userinfo);

    expect(resolveAppConfigForUser).not.toHaveBeenCalled();
    expect(getAppConfig).toHaveBeenCalledWith({ skipRuntimeAugmentation: true, failClosed: true });
    expect(getAppConfig).toHaveBeenCalledWith({
      role: 'ADMIN',
      skipRuntimeAugmentation: true,
      failClosed: true,
    });
    expect(getAppConfig).not.toHaveBeenCalledWith({ baseOnly: true });
  });

  it("refuses a first sign-in the USER role's domain list excludes, creating nothing", async () => {
    countUsersForBootstrap.mockResolvedValue(3);
    isEmailDomainAllowed.mockImplementation(
      jest.requireActual('@librechat/api').isEmailDomainAllowed,
    );
    getAppConfig.mockImplementation(async (options) =>
      options?.role === 'USER' ? { registration: { allowedDomains: ['other.example'] } } : {},
    );

    const userinfo = { uid: 'uid-new', mail: 'newuser@example.com', cn: 'New User' };
    const { user, info } = await callVerify(userinfo);

    expect(user).toBe(false);
    expect(info).toEqual({ message: 'Email domain not allowed' });
    expect(createUserIfAbsent).not.toHaveBeenCalled();
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('resolves the account config for an existing user without a tenant', async () => {
    const existing = {
      _id: 'u4',
      provider: 'ldap',
      email: 'deployment@example.com',
      ldapId: 'uid-deployment',
      role: 'USER',
    };
    findUser.mockResolvedValue(existing);
    resolveAppConfigForUser.mockResolvedValue({
      registration: { allowedDomains: ['other.example'] },
    });
    isEmailDomainAllowed.mockImplementation(
      jest.requireActual('@librechat/api').isEmailDomainAllowed,
    );

    const userinfo = { uid: 'uid-deployment', mail: 'deployment@example.com', cn: 'Dep' };
    const { user, info } = await callVerify(userinfo);

    expect(resolveAppConfigForUser).toHaveBeenCalledWith(getAppConfig, existing);
    expect(user).toBe(false);
    expect(info).toEqual({ message: 'Email domain not allowed' });
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('rejects before the user lookup when the __base__ override excludes the domain', async () => {
    isEmailDomainAllowed.mockImplementation(
      jest.requireActual('@librechat/api').isEmailDomainAllowed,
    );
    getAppConfig.mockImplementation(async (options) =>
      options?.baseOnly ? {} : { registration: { allowedDomains: ['corp.example'] } },
    );

    const userinfo = { uid: 'uid-new', mail: 'newuser@example.com', cn: 'New User' };
    const { user, info } = await callVerify(userinfo);

    expect(user).toBe(false);
    expect(info).toEqual({ message: 'Email domain not allowed' });
    expect(findUser).not.toHaveBeenCalled();
    expect(createUserIfAbsent).not.toHaveBeenCalled();
  });

  it('fails the login when the pre-auth config cannot be read', async () => {
    getAppConfig.mockRejectedValue(new Error('override read failed'));

    const userinfo = { uid: 'uid-new', mail: 'newuser@example.com', cn: 'New User' };

    await expect(callVerify(userinfo)).rejects.toThrow('override read failed');
    expect(findUser).not.toHaveBeenCalled();
  });

  it('should block login when tenant config restricts the domain', async () => {
    const existing = {
      _id: 'u-blocked',
      provider: 'ldap',
      ldapId: 'uid-tenant',
      tenantId: 'tenant-strict',
      role: 'USER',
    };
    findUser.mockResolvedValue(existing);
    resolveAppConfigForUser.mockResolvedValue({
      registration: { allowedDomains: ['other.com'] },
    });
    isEmailDomainAllowed.mockReturnValueOnce(true).mockReturnValueOnce(false);

    const userinfo = { uid: 'uid-tenant', mail: 'user@example.com', givenName: 'Test', cn: 'Test' };
    const { user, info } = await callVerify(userinfo);

    expect(user).toBe(false);
    expect(info).toEqual({ message: 'Email domain not allowed' });
  });

  describe('concurrent first login', () => {
    const userinfo = {
      uid: 'uid-race',
      mail: 'race@example.com',
      givenName: 'Race',
      cn: 'Race User',
    };

    const raceCreateWith = (existingUser) => {
      let created = false;
      findUser.mockImplementation(async (query) =>
        created && query.ldapId === existingUser.ldapId ? existingUser : null,
      );
      createUserIfAbsent.mockImplementation(async () => {
        created = true;
        return { ok: false, error: { code: 'user_exists' } };
      });
    };

    it("continues as the other request's account with this login's LDAP values", async () => {
      raceCreateWith({
        _id: 'winner-id',
        provider: 'ldap',
        ldapId: 'uid-race',
        email: 'old@example.com',
        username: 'old-username',
        name: 'Old Name',
        role: 'USER',
      });

      const { user } = await callVerify(userinfo);

      expect(createUserIfAbsent).toHaveBeenCalledTimes(1);
      expect(updateUser).toHaveBeenCalledWith(
        'winner-id',
        expect.objectContaining({
          ldapId: 'uid-race',
          email: 'race@example.com',
          username: 'Race',
          name: 'Race User',
        }),
      );
      expect(user).toEqual(expect.objectContaining({ _id: 'winner-id' }));
    });

    it("fails the login when the recovered tenant account's policy rejects the email", async () => {
      getAppConfig.mockImplementation(async (options) =>
        options?.tenantId ? { registration: { allowedDomains: ['other.example'] } } : {},
      );
      raceCreateWith({
        _id: 'tenant-id',
        provider: 'ldap',
        ldapId: 'uid-race',
        tenantId: 'tenant-a',
      });

      const { user, info } = await callVerify(userinfo);

      expect(user).toBe(false);
      expect(info).toEqual({ message: 'Email domain not allowed' });
      expect(updateUser).not.toHaveBeenCalled();
    });

    it("fails the login when the recovered account's role policy rejects the email", async () => {
      getAppConfig.mockImplementation(async (options) =>
        options?.role === 'USER' ? { registration: { allowedDomains: ['other.example'] } } : {},
      );
      raceCreateWith({ _id: 'winner-id', provider: 'ldap', ldapId: 'uid-race', role: 'USER' });

      const { user, info } = await callVerify(userinfo);

      expect(user).toBe(false);
      expect(info).toEqual({ message: 'Email domain not allowed' });
      expect(updateUser).not.toHaveBeenCalled();
    });

    it('fails the login when the recovered account belongs to another provider', async () => {
      raceCreateWith({ _id: 'google-id', provider: 'google', ldapId: 'uid-race' });

      const { user, info } = await callVerify(userinfo);

      expect(user).toBe(false);
      expect(info).toEqual({ message: ErrorTypes.AUTH_FAILED });
      expect(updateUser).not.toHaveBeenCalled();
    });
  });
});
