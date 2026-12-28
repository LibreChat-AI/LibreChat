import jwt from 'jsonwebtoken';
import type { Response } from 'express';
import type { StoredTwoFactorAccount } from './twoFactor';
import type { LoginDependencies } from './login';
import { createLoginController } from './login';

const ORIGINAL_JWT_SECRET = process.env.JWT_SECRET;
const ORIGINAL_ENFORCE_2FA = process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION;
const ORIGINAL_AZURE_ACCOUNT = process.env.AZURE_STORAGE_ACCOUNT_NAME;

function mockResponse() {
  const res: { status: jest.Mock; json: jest.Mock; send: jest.Mock } = {
    status: jest.fn(),
    json: jest.fn(),
    send: jest.fn(),
  };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  res.send.mockReturnValue(res);
  return res as unknown as Response;
}

function makeUser(overrides: Partial<StoredTwoFactorAccount> = {}): StoredTwoFactorAccount {
  return {
    _id: 'user-1',
    provider: 'local',
    twoFactorEnabled: false,
    ...overrides,
  } as unknown as StoredTwoFactorAccount;
}

function makeDeps(overrides: Partial<LoginDependencies> = {}): LoginDependencies {
  return {
    getUserById: jest.fn().mockResolvedValue(null),
    deleteAllUserSessions: jest.fn().mockResolvedValue({}),
    clearCloudFrontCookies: jest.fn(),
    generate2FATempToken: jest.fn().mockReturnValue('2fa-temp-token'),
    setAuthTokens: jest.fn().mockResolvedValue('jwt-token'),
    ...overrides,
  };
}

describe('createLoginController authMethod', () => {
  beforeEach(() => {
    process.env.JWT_SECRET = 'test-secret';
    delete process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION;
  });

  afterAll(() => {
    if (ORIGINAL_JWT_SECRET === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = ORIGINAL_JWT_SECRET;
    }
    if (ORIGINAL_ENFORCE_2FA === undefined) {
      delete process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION;
    } else {
      process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION = ORIGINAL_ENFORCE_2FA;
    }
    if (ORIGINAL_AZURE_ACCOUNT === undefined) {
      delete process.env.AZURE_STORAGE_ACCOUNT_NAME;
    } else {
      process.env.AZURE_STORAGE_ACCOUNT_NAME = ORIGINAL_AZURE_ACCOUNT;
    }
  });

  describe('what follows a sign-in', () => {
    const login = async (deps: LoginDependencies, user: StoredTwoFactorAccount) => {
      const controller = createLoginController(deps);
      const res = mockResponse();
      await controller({ user } as unknown as Parameters<typeof controller>[0], res);
      return res;
    };

    it('starts once the answer is sent', async () => {
      const onSignIn = jest.fn();
      const user = makeUser();
      const res = await login(makeDeps({ onSignIn }), user);
      expect(onSignIn).toHaveBeenCalledWith(user);
      expect(jest.mocked(res.send).mock.invocationCallOrder[0]).toBeLessThan(
        onSignIn.mock.invocationCallOrder[0],
      );
    });

    it('does not start while a second factor is owed, or when no session could be made', async () => {
      const onSignIn = jest.fn();
      await login(makeDeps({ onSignIn }), makeUser({ twoFactorEnabled: true }));
      const setAuthTokens = jest.fn().mockRejectedValue(new Error('store unavailable'));
      const failed = await login(makeDeps({ onSignIn, setAuthTokens }), makeUser());
      expect(failed.status).toHaveBeenCalledWith(500);
      expect(onSignIn).not.toHaveBeenCalled();
    });
  });

  describe('the two-factor challenge branch', () => {
    it('carries the overriding auth method into the 2FA challenge token', async () => {
      const generate2FATempToken = jest.fn().mockReturnValue('2fa-temp-token');
      const deps = makeDeps({ generate2FATempToken });
      const controller = createLoginController(deps);
      const user = makeUser({ twoFactorEnabled: true });
      const req = { user, authMethod: 'passkey' } as unknown as Parameters<typeof controller>[0];
      const res = mockResponse();

      await controller(req, res);

      expect(generate2FATempToken).toHaveBeenCalledWith('user-1', undefined, 'passkey');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ twoFAPending: true, tempToken: '2fa-temp-token' });
    });

    it("falls back to 'local' when nothing set req.authMethod", async () => {
      const generate2FATempToken = jest.fn().mockReturnValue('2fa-temp-token');
      const deps = makeDeps({ generate2FATempToken });
      const controller = createLoginController(deps);
      const user = makeUser({ twoFactorEnabled: true });
      const req = { user } as unknown as Parameters<typeof controller>[0];
      const res = mockResponse();

      await controller(req, res);

      expect(generate2FATempToken).toHaveBeenCalledWith('user-1', undefined, 'local');
    });

    it('does not mint a 2FA challenge when the account has no second factor enabled', async () => {
      const generate2FATempToken = jest.fn().mockReturnValue('2fa-temp-token');
      const deps = makeDeps({ generate2FATempToken });
      const controller = createLoginController(deps);
      const user = makeUser({ twoFactorEnabled: false });
      const req = { user } as unknown as Parameters<typeof controller>[0];
      const res = mockResponse();

      await controller(req, res);

      expect(generate2FATempToken).not.toHaveBeenCalled();
      expect(res.json).not.toHaveBeenCalledWith(expect.objectContaining({ twoFAPending: true }));
      expect(res.send).toHaveBeenCalled();
    });
  });

  describe('the required-enrollment branch', () => {
    beforeEach(() => {
      process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION = 'true';
    });

    it('carries the overriding auth method into the enrollment setup token', async () => {
      const deps = makeDeps();
      const controller = createLoginController(deps);
      const user = makeUser({ twoFactorEnabled: false, provider: 'local' });
      const req = { user, authMethod: 'passkey' } as unknown as Parameters<typeof controller>[0];
      const res = mockResponse();

      await controller(req, res);

      const tempToken = (res.json as jest.Mock).mock.calls[0][0].tempToken;
      const decoded = jwt.decode(tempToken) as jwt.JwtPayload;
      expect(decoded.authMethod).toBe('passkey');
    });

    it("falls back to 'local' when nothing set req.authMethod", async () => {
      const deps = makeDeps();
      const controller = createLoginController(deps);
      const user = makeUser({ twoFactorEnabled: false, provider: 'local' });
      const req = { user } as unknown as Parameters<typeof controller>[0];
      const res = mockResponse();

      await controller(req, res);

      const tempToken = (res.json as jest.Mock).mock.calls[0][0].tempToken;
      const decoded = jwt.decode(tempToken) as jwt.JwtPayload;
      expect(decoded.authMethod).toBe('local');
    });
  });

  describe('the completed-login branch', () => {
    it('returns a clean configured Azure avatar without changing the stored user', async () => {
      process.env.AZURE_STORAGE_ACCOUNT_NAME = 'account';
      const url = 'https://account.blob.core.windows.net/files/images/user-1/avatar.png';
      const user = { ...makeUser(), avatar: `${url}?sv=1&sig=placeholder&manual=true` };
      const req = { user } as unknown as Parameters<ReturnType<typeof createLoginController>>[0];
      const res = mockResponse();
      await createLoginController(
        makeDeps({ endpoint: `https://account.blob.core.windows.net/files/` }),
      )(req, res);
      expect(res.send).toHaveBeenCalledWith({
        token: 'jwt-token',
        user: expect.objectContaining({ avatar: `${url}?manual=true` }),
      });
      expect(user.avatar).toContain('sig=');
    });

    it('records the overriding auth method on the minted session', async () => {
      const setAuthTokens = jest.fn().mockResolvedValue('jwt-token');
      const deps = makeDeps({ setAuthTokens });
      const controller = createLoginController(deps);
      const user = makeUser({ twoFactorEnabled: false, provider: 'local' });
      const req = { user, authMethod: 'passkey' } as unknown as Parameters<typeof controller>[0];
      const res = mockResponse();

      await controller(req, res);

      expect(setAuthTokens).toHaveBeenCalledWith(
        'user-1',
        res,
        null,
        req,
        expect.objectContaining({ authMethod: 'passkey' }),
      );
    });

    it("records 'local' on the minted session when nothing set req.authMethod", async () => {
      const setAuthTokens = jest.fn().mockResolvedValue('jwt-token');
      const deps = makeDeps({ setAuthTokens });
      const controller = createLoginController(deps);
      const user = makeUser({ twoFactorEnabled: false, provider: 'local' });
      const req = { user } as unknown as Parameters<typeof controller>[0];
      const res = mockResponse();

      await controller(req, res);

      expect(setAuthTokens).toHaveBeenCalledWith(
        'user-1',
        res,
        null,
        req,
        expect.objectContaining({ authMethod: 'local' }),
      );
    });
  });
});
