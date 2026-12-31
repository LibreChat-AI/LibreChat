import jwt from 'jsonwebtoken';
import { createServer } from 'http';
import { generateKeyPairSync } from 'crypto';
import { logger } from '@librechat/data-schemas';
import type { Request, RequestHandler, Response } from 'express';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { TAgentsEndpoint } from 'librechat-data-provider';
import type { JwtHeader, JwtPayload } from 'jsonwebtoken';
import type { Server, ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import { clearRemoteAgentAuthCache, createRemoteAgentAuth } from './remoteAgentAuth';
import { createOidcDownloader, verifyOidcAccessToken } from '../auth/oidc';

type RemoteApi = NonNullable<TAgentsEndpoint['remoteApi']>;
type RemoteOidc = NonNullable<NonNullable<RemoteApi['auth']>['oidc']>;
type TokenCase = { name: string; claims: JwtPayload; header?: Partial<JwtHeader> };

const LOGIN = 'login-app';
const API = 'https://librechat.example.com/agents';
const KEY_ID = 'provider-key';
const SUBJECT = 'person-1';
const ENTRA = { tid: 'directory-1', oid: 'object-1', uti: 'unique-1' };

const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk = {
  ...keyPair.publicKey.export({ format: 'jwk' }),
  alg: 'RS256',
  kid: KEY_ID,
  use: 'sig',
};
const originalEnv = { ...process.env };

let issuer: string;
let server: Server;

function sendJson(res: ServerResponse, body: unknown): void {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function sign(claims: JwtPayload, header: Partial<JwtHeader> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    { iss: issuer, sub: SUBJECT, iat: now, exp: now + 300, ...claims },
    keyPair.privateKey,
    { algorithm: 'RS256', header: { alg: 'RS256', kid: KEY_ID, ...header } },
  );
}

function createConfig(oidc: Partial<RemoteOidc>, apiKey: boolean): AppConfig {
  const endpoints = {
    agents: {
      remoteApi: {
        auth: {
          apiKey: { enabled: apiKey },
          oidc: { enabled: true, issuer, audience: LOGIN, ...oidc },
        },
      },
    },
  };
  return { endpoints, config: { endpoints } } as AppConfig;
}

async function call(
  token: string,
  oidc: Partial<RemoteOidc> = {},
  {
    apiKey = false,
    tenant,
    tenantOidc = {},
    loginClientId = LOGIN,
  }: {
    apiKey?: boolean;
    tenant?: string;
    tenantOidc?: Partial<RemoteOidc>;
    loginClientId?: string | null;
  } = {},
) {
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  const next = jest.fn();
  const apiKeyMiddleware = jest.fn<void, Parameters<RequestHandler>>((_req, response) => {
    response.status(401).json({ error: 'Invalid API key' });
  });
  const user = {
    _id: '507f1f77bcf86cd799439011',
    role: 'USER',
    provider: 'openid',
    openidId: SUBJECT,
    openidIssuer: issuer,
    tenantId: tenant,
  } as unknown as IUser;

  await createRemoteAgentAuth({
    apiKeyMiddleware,
    loginClientId: loginClientId ?? undefined,
    findUser: jest.fn().mockResolvedValue(user),
    getRolesByNames: jest.fn().mockResolvedValue([]),
    updateUser: jest.fn().mockResolvedValue(user),
    isPrincipalActive: jest.fn().mockResolvedValue(true),
    getAppConfig: jest.fn(async (options) =>
      createConfig(options?.tenantId ? { ...oidc, ...tenantOidc } : oidc, apiKey),
    ),
  })(
    { headers: { authorization: `Bearer ${token}` } } as Request,
    res as unknown as Response,
    next,
  );
  return { accepted: next.mock.calls.length === 1, res, apiKeyMiddleware };
}

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/.well-known/openid-configuration') {
      sendJson(res, { issuer, jwks_uri: `${issuer}/keys` });
      return;
    }
    if (req.url === '/keys') {
      sendJson(res, { keys: [publicJwk] });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  delete process.env.OPENID_JWKS_URL;
  delete process.env.OPENID_ROLE_SYNC_ENABLED;
  clearRemoteAgentAuthCache();
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  process.env = originalEnv;
  clearRemoteAgentAuthCache();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
});

const accessTokens: TokenCase[] = [
  {
    name: 'Entra v2, a person',
    claims: { ...ENTRA, aud: LOGIN, ver: '2.0', azp: LOGIN, azpacr: '1', scp: 'run' },
  },
  {
    name: 'Entra v2, an app',
    claims: { ...ENTRA, aud: LOGIN, ver: '2.0', azp: 'job', azpacr: '1', roles: ['R'] },
  },
  {
    name: 'Entra v1, a person',
    claims: { ...ENTRA, aud: LOGIN, ver: '1.0', appid: 'cli', scp: 'run' },
  },
  {
    name: 'Entra v1, an app',
    claims: { ...ENTRA, aud: LOGIN, ver: '1.0', appid: 'job', idtyp: 'app' },
  },
  {
    name: 'Keycloak',
    claims: { aud: LOGIN, typ: 'Bearer', azp: LOGIN, scope: 'openid', sid: 's' },
  },
  {
    name: 'Keycloak before 25',
    claims: { aud: LOGIN, typ: 'Bearer', azp: LOGIN, scope: 'openid', nonce: 'n' },
  },
  { name: 'Keycloak, no optional claims', claims: { aud: LOGIN, typ: 'Bearer' } },
  { name: 'Okta', claims: { aud: LOGIN, ver: 1, cid: 'client', uid: 'u', scp: ['run'] } },
  {
    name: 'Auth0',
    claims: { aud: [LOGIN, 'https://tenant/userinfo'], azp: 'client', scope: 'openid run' },
  },
  {
    name: 'RFC 9068',
    claims: { aud: LOGIN, client_id: 'client', jti: 'j' },
    header: { typ: 'at+jwt' },
  },
  { name: 'RFC 9068, header alone', claims: { aud: LOGIN }, header: { typ: 'application/at+jwt' } },
  {
    name: 'Cognito',
    claims: { aud: LOGIN, token_use: 'access', client_id: 'client', scope: 'run' },
  },
];

const idTokens: TokenCase[] = [
  {
    name: 'client or scope claim',
    claims: { ...ENTRA, aud: LOGIN, ver: '2.0', name: 'P', roles: ['R'] },
  },
  {
    name: 'client or scope claim',
    claims: { ...ENTRA, aud: LOGIN, ver: '1.0', unique_name: 'P', nonce: 'n' },
  },
  { name: 'client or scope claim', claims: { aud: LOGIN, nonce: 'n', sid: 's', name: 'P' } },
  { name: 'client or scope claim', claims: { aud: [LOGIN, 'other'], name: 'P' } },
  { name: 'typ', claims: { aud: LOGIN, typ: 'ID', azp: LOGIN, scope: 'openid' } },
  { name: 'token_use', claims: { aud: LOGIN, token_use: 'id', 'cognito:username': 'p' } },
  { name: 'at_hash', claims: { aud: LOGIN, azp: LOGIN, at_hash: 'h', email: 'p@example.com' } },
  { name: 'c_hash', claims: { aud: LOGIN, azp: LOGIN, c_hash: 'h' } },
];

const contradictions: TokenCase[] = [
  {
    name: 'at_hash',
    claims: { aud: LOGIN, client_id: 'c', at_hash: 'h' },
    header: { typ: 'at+jwt' },
  },
  { name: 'typ', claims: { aud: LOGIN, token_use: 'access', typ: 'ID' } },
  { name: 'token_use', claims: { aud: LOGIN, token_use: 'id', typ: 'Bearer', scope: 'run' } },
];

describe('agent API token kinds', () => {
  it.each(accessTokens)('accepts an access token: $name', async ({ claims, header }) => {
    expect((await call(sign(claims, header))).accepted).toBe(true);
  });

  it.each([...idTokens, ...contradictions])(
    'refuses an ID token by its sign: $name',
    async ({ name, claims, header }) => {
      const warn = jest.spyOn(logger, 'warn').mockReturnValue(logger);
      const error = jest.spyOn(logger, 'error').mockReturnValue(logger);
      const token = sign({ ...claims, email: 'person@example.com' }, header);
      const { accepted, res } = await call(token);

      expect(accepted).toBe(false);
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ error: 'Unauthorized' });
      expect(error).not.toHaveBeenCalled();
      expect(warn.mock.calls).toEqual([
        [expect.stringMatching(/ID token refused .*remoteApi\.auth\.oidc\.tokenUse/)],
      ]);
      const [[line]] = warn.mock.calls;
      expect(line).toContain(name);
      expect(line).not.toContain('person@example.com');
      expect(line).not.toContain(LOGIN);
      expect(line).not.toContain(token);
    },
  );

  it('answers an ID token like any other wrong token when agent API keys are on', async () => {
    const warn = jest.spyOn(logger, 'warn').mockReturnValue(logger);
    const idToken = await call(sign({ aud: LOGIN }), {}, { apiKey: true });
    expect(warn).toHaveBeenCalledTimes(1);
    const wrongAudience = await call(sign({ aud: 'x', azp: 'c' }), {}, { apiKey: true });

    expect(idToken.accepted).toBe(false);
    expect(idToken.apiKeyMiddleware).toHaveBeenCalledTimes(1);
    expect(idToken.res.status.mock.calls).toEqual(wrongAudience.res.status.mock.calls);
    expect(idToken.res.json.mock.calls).toEqual(wrongAudience.res.json.mock.calls);
  });

  describe('a token without client, scope or type', () => {
    const bare = (aud: string) => sign({ aud, name: 'P' });
    const entra = (aud: string) => sign({ ...ENTRA, aud, ver: '2.0', name: 'P' });

    it('is accepted for an audience other than the login app, except from Entra', async () => {
      expect((await call(bare(API), { audience: API })).accepted).toBe(true);
      expect((await call(entra(API), { audience: API })).accepted).toBe(false);
    });

    it.each([null, ''])(
      'is refused from Entra alone when the website has no OpenID sign-in (%p)',
      async (loginClientId) => {
        expect((await call(bare(LOGIN), {}, { loginClientId })).accepted).toBe(true);
        expect((await call(entra(LOGIN), {}, { loginClientId })).accepted).toBe(false);
      },
    );
  });

  describe('tokenUse', () => {
    it.each(idTokens)('`any` takes a token with the sign $name', async ({ claims, header }) => {
      expect((await call(sign(claims, header), { tokenUse: 'any' })).accepted).toBe(true);
    });

    it('`any` keeps the checks of audience and scope', async () => {
      const token = sign({ aud: LOGIN });
      expect((await call(token, { tokenUse: 'any', audience: API })).accepted).toBe(false);
      expect((await call(token, { tokenUse: 'any', scope: 'run' })).accepted).toBe(false);
    });

    it('`access` requires the claim of the Management API', async () => {
      const claims = { aud: LOGIN, client_id: 'c', scope: 'run' };
      const cognito = sign({ ...claims, token_use: 'access' });
      expect((await call(cognito, { tokenUse: 'access' })).accepted).toBe(true);
      expect((await call(sign(claims), { tokenUse: 'access' })).accepted).toBe(false);
    });

    it("follows the setting of the user's tenant", async () => {
      const token = sign({ aud: LOGIN });
      const warn = jest.spyOn(logger, 'warn').mockReturnValue(logger);
      const strict = { tenant: 'tenant-a', tenantOidc: { tokenUse: undefined } };
      expect((await call(token, { tokenUse: 'any' }, strict)).accepted).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('tokenUse'));
      expect((await call(token, { tokenUse: 'any' }, { tenant: 'tenant-a' })).accepted).toBe(true);
    });
  });

  it('checks the kind of token only for a caller that asks for it', async () => {
    const options = { downloader: createOidcDownloader(), operator: { issuer } };
    await expect(
      verifyOidcAccessToken(sign({ aud: LOGIN, at_hash: 'h' }), { issuer }, options),
    ).resolves.toMatchObject({ sub: SUBJECT });
  });
});
