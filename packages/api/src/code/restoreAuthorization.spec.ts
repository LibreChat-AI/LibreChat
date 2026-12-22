import { generateKeyPairSync, verify } from 'node:crypto';
import { SYSTEM_TENANT_ID, tenantStorage } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types/http';
import { getCodeApiAuthHeaders, getCodeApiTenantId, isCodeApiJwtAuthEnabled } from '~/auth/codeapi';
import { createRestoreAuthorization } from './restoreAuthorization';

const owner = { user: 'owner', tenantId: 'tenant-a', conversationId: 'chat' };
const binding = {
  environmentId: 'environment',
  workspaceId: 'primary',
  controlPlaneId: 'control-plane',
  workerId: 'worker',
  pairingId: 'pairing',
  lane: 'source',
  epoch: 4,
};
const worker = {
  ...binding,
  owner: 'principal' as const,
  principal: { type: 'user', id: owner.user },
  tenant: owner.tenantId,
};
const signing = generateKeyPairSync('ed25519');
type Deps = Parameters<typeof createRestoreAuthorization>[0];

function request({ user, tenantId }: { user: string; tenantId?: string }, authStrategy = 'jwt') {
  const req = {
    authStrategy,
    user: { id: user, tenantId, role: 'ADMIN', openidId: 'provider-subject' },
  } as ServerRequest;
  return Object.assign(req, {
    body: { user: owner.user, tenantId: owner.tenantId, workerId: 'browser-worker' },
  });
}

function verifyClaims(authorization: string, claims: object) {
  const [header, payload, signature] = authorization.slice('Bearer '.length).split('.');
  expect(authorization).toMatch(/^Bearer /);
  expect(
    verify(
      null,
      Buffer.from(`${header}.${payload}`),
      signing.publicKey,
      Buffer.from(signature, 'base64url'),
    ),
  ).toBe(true);
  expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toMatchObject(claims);
}

let readOwnedChat: jest.MockedFunction<Deps['readOwnedChat']>;
let resolveWorker: jest.MockedFunction<Deps['resolveWorker']>;

function authorize(strictTenantIsolation = true) {
  return createRestoreAuthorization({
    readOwnedChat,
    resolveWorker,
    strictTenantIsolation,
    getContext: () => tenantStorage.getStore(),
    signing: isCodeApiJwtAuthEnabled()
      ? {
          tenant: getCodeApiTenantId,
          bearer: async (req, workerId) =>
            (await getCodeApiAuthHeaders(req, workerId)).Authorization,
        }
      : null,
  });
}

function check(
  req = request(owner),
  context = { userId: owner.user, tenantId: owner.tenantId },
  strict = true,
) {
  return tenantStorage.run(context, () => authorize(strict)(req, owner.conversationId));
}

beforeEach(() => {
  const env = {
    ...process.env,
    CODEAPI_AUTH_PROVIDER: 'librechat-jwt',
    CODEAPI_JWT_ENABLED: 'false',
    CODEAPI_JWT_ALGORITHM: 'EdDSA',
    CODEAPI_JWT_PRIVATE_JWK_JSON: JSON.stringify(signing.privateKey.export({ format: 'jwk' })),
    CODEAPI_JWT_SINGLE_TENANT_ID: 'single-tenant-claim',
    TENANT_ISOLATION_STRICT: 'true',
  };
  jest.replaceProperty(process, 'env', env);
  delete process.env.CODEAPI_JWT_PRIVATE_KEY;
  delete process.env.CODEAPI_JWT_PRIVATE_KEY_BASE64;
  readOwnedChat = jest.fn(async (scope) =>
    scope.user === owner.user &&
    scope.tenantId === owner.tenantId &&
    scope.conversationId === owner.conversationId
      ? { binding }
      : null,
  );
  resolveWorker = jest.fn<ReturnType<Deps['resolveWorker']>, Parameters<Deps['resolveWorker']>>(
    async () => worker,
  );
});

it.each([
  ['jwt', 'librechat_jwt'],
  ['openidJwt', 'openid_reuse'],
])(
  'binds verified %s identity to the resolved worker, not request fields',
  async (strategy, principal_source) => {
    const result = await check(request(owner, strategy));
    expect(result).toMatchObject({ state: 'authorized', scope: owner, binding });
    if (result.state !== 'authorized') throw new Error('Expected worker authorization');
    expect(readOwnedChat).toHaveBeenCalledWith(owner);
    expect(resolveWorker).toHaveBeenCalledWith(owner, binding);
    verifyClaims(result.authorization, {
      sub: owner.user,
      tenant_id: owner.tenantId,
      code_worker_id: binding.workerId,
      principal_source,
    });
  },
);

it.each(['other-user', 'other-tenant'])(
  'does not distinguish a foreign chat from an absent chat (%s)',
  async (partition) => {
    const actor =
      partition === 'other-user'
        ? { ...owner, user: partition }
        : { ...owner, tenantId: partition };
    await expect(
      check(request(actor), { userId: actor.user, tenantId: actor.tenantId }),
    ).resolves.toEqual({ state: 'not_found' });
    expect(readOwnedChat).toHaveBeenCalledWith(actor);
    expect(resolveWorker).not.toHaveBeenCalled();
  },
);

it('rejects unauthenticated, programmatic, mismatched, reserved and strict tenantless contexts before reading', async () => {
  const withoutTenant = { user: owner.user, tenantId: '' };
  await expect(authorize()(request(owner), 'chat')).resolves.toEqual({ state: 'not_found' });
  for (const [req, context] of [
    [request(owner, 'apiKey'), { userId: owner.user, tenantId: owner.tenantId }],
    [request(owner), { userId: 'other', tenantId: owner.tenantId }],
    [request(owner), { userId: owner.user, tenantId: 'other' }],
    [request(withoutTenant), { userId: owner.user, tenantId: '' }],
    ...[SYSTEM_TENANT_ID, '_'].map(
      (tenantId) => [request({ ...owner, tenantId }), { userId: owner.user, tenantId }] as const,
    ),
  ] as const) {
    await expect(check(req, context)).resolves.toEqual({ state: 'not_found' });
  }
  expect(readOwnedChat).not.toHaveBeenCalled();
  expect(resolveWorker).not.toHaveBeenCalled();
});

it('keeps the legacy storage partition separate from the bridge tenant claim', async () => {
  process.env.TENANT_ISOLATION_STRICT = 'false';
  readOwnedChat.mockResolvedValue({ binding });
  resolveWorker.mockResolvedValue({ ...worker, tenant: 'single-tenant-claim' });
  const result = await check(
    request({ user: owner.user }),
    { userId: owner.user, tenantId: '' },
    false,
  );
  expect(readOwnedChat).toHaveBeenCalledWith({ ...owner, tenantId: undefined });
  if (result.state !== 'authorized') throw new Error('Expected worker authorization');
  verifyClaims(result.authorization, {
    sub: owner.user,
    tenant_id: 'single-tenant-claim',
    code_worker_id: binding.workerId,
  });
});

it.each([
  ['no live evidence', null],
  ['deployment worker', { ...worker, owner: 'deployment' as const }],
  ['group grant', { ...worker, principal: { type: 'group', id: owner.user } }],
  ['other owner', { ...worker, principal: { type: 'user', id: 'other' } }],
  ['other tenant', { ...worker, tenant: 'other' }],
  ['other environment', { ...worker, environmentId: 'other' }],
  ['other control plane', { ...worker, controlPlaneId: 'other' }],
  ['other worker', { ...worker, workerId: 'other' }],
  ['re-pair', { ...worker, pairingId: 'other' }],
])('does not authorize %s', async (_label, evidence) => {
  resolveWorker.mockResolvedValue(evidence);
  await expect(check()).resolves.toEqual({ state: 'unavailable' });
});

it('does not accept legacy chats, malformed bindings, or unsigned fallback', async () => {
  readOwnedChat.mockResolvedValueOnce({});
  await expect(check()).resolves.toEqual({ state: 'unavailable' });
  readOwnedChat.mockResolvedValueOnce({ binding: { ...binding, workerId: '' } });
  await expect(check()).resolves.toEqual({ state: 'unavailable' });
  process.env.CODEAPI_AUTH_PROVIDER = 'static';
  await expect(check()).resolves.toEqual({ state: 'unavailable' });
  expect(resolveWorker).not.toHaveBeenCalled();
});

it('fails closed when signing is unavailable', async () => {
  delete process.env.CODEAPI_JWT_PRIVATE_JWK_JSON;
  await expect(check()).rejects.toThrow('Code API JWT signing key is not configured');
});
