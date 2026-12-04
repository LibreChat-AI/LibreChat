import { generateKeyPairSync } from 'node:crypto';
import { PrincipalType } from 'librechat-data-provider';
import type { GroundmarkPrincipal, GroundmarkResolverDeps } from './resolver';
import { createGroundmarkResolver } from './resolver';

const key = generateKeyPairSync('ed25519').privateKey;

const identity = (overrides: Record<string, unknown> = {}) => ({
  id: 'purchasing',
  domain: 'agent.example.com',
  keyEnv: 'GM_KEY',
  agents: ['agent_buyer'],
  allow: [{ type: 'group', id: 'buyers' }],
  audiences: [{ domain: 'supplier.example.com' }],
  ...overrides,
});

/** Principals as getUserPrincipals reports them for user u1, in group `buyers`, role USER. */
const memberOfBuyers: GroundmarkPrincipal[] = [
  { principalType: PrincipalType.USER, principalId: { toString: () => 'u1' } },
  { principalType: PrincipalType.ROLE, principalId: 'USER' },
  { principalType: PrincipalType.GROUP, principalId: { toString: () => 'buyers' } },
  { principalType: PrincipalType.PUBLIC },
];

function setup(
  identities: unknown[] = [identity()],
  principals: GroundmarkPrincipal[] = memberOfBuyers,
  overrides: Partial<GroundmarkResolverDeps> = {},
) {
  const getUserPrincipals = jest.fn(async () => principals);
  const loadKey = jest.fn(async () => ({ ok: true as const, value: key }));
  const resolver = createGroundmarkResolver({
    config: { identities },
    getUserPrincipals,
    loadKey,
    ...overrides,
  });
  return { resolver, getUserPrincipals, loadKey };
}

const request = (overrides: Record<string, unknown> = {}) => ({
  agentId: 'agent_buyer',
  user: { id: 'u1', role: 'USER' },
  url: 'https://supplier.example.com/agent/orders?status=open',
  operation: 'listOrders',
  ...overrides,
});

const codeOf = (result: Awaited<ReturnType<ReturnType<typeof setup>['resolver']['resolve']>>) =>
  result.ok ? 'ok' : result.error.code;

describe('Groundmark resolver', () => {
  it('returns a signer for an allowed user, agent and destination', async () => {
    const { resolver, getUserPrincipals } = setup();
    const result = await resolver.resolve(request());

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.identity.id).toBe('purchasing');
      expect(result.value.signer.domain).toBe('agent.example.com');
    }
    expect(getUserPrincipals).toHaveBeenCalledWith({
      userId: 'u1',
      role: 'USER',
      idOnTheSource: undefined,
    });
  });

  it('passes a known external id, so Entra group memberships are found', async () => {
    const { resolver, getUserPrincipals } = setup();
    await resolver.resolve(
      request({ user: { id: 'u1', role: 'USER', idOnTheSource: 'entra-oid' } }),
    );
    expect(getUserPrincipals).toHaveBeenCalledWith({
      userId: 'u1',
      role: 'USER',
      idOnTheSource: 'entra-oid',
    });
  });

  it('refuses an agent no identity names', async () => {
    const { resolver } = setup();
    expect(codeOf(await resolver.resolve(request({ agentId: 'agent_other' })))).toBe('no_identity');
  });

  it('refuses a destination outside the audiences', async () => {
    const { resolver } = setup();
    const result = await resolver.resolve(request({ url: 'https://attacker.example.com/x' }));
    expect(codeOf(result)).toBe('audience_not_allowed');
  });

  it('matches the audience host exactly, not as a suffix', async () => {
    const { resolver } = setup();
    for (const url of [
      'https://evil-supplier.example.com/x',
      'https://supplier.example.com.attacker.test/x',
      'https://api.supplier.example.com/x',
    ]) {
      expect(codeOf(await resolver.resolve(request({ url })))).toBe('audience_not_allowed');
    }
  });

  it('only signs over HTTPS', async () => {
    const { resolver } = setup();
    const result = await resolver.resolve(request({ url: 'http://supplier.example.com/x' }));
    expect(codeOf(result)).toBe('insecure_transport');
  });

  it('enforces the operation allow-list when one is set', async () => {
    const { resolver } = setup([
      identity({ audiences: [{ domain: 'supplier.example.com', operations: ['listOrders'] }] }),
    ]);
    expect(codeOf(await resolver.resolve(request()))).toBe('ok');
    expect(codeOf(await resolver.resolve(request({ operation: 'placeOrder' })))).toBe(
      'operation_not_allowed',
    );
    expect(codeOf(await resolver.resolve(request({ operation: undefined })))).toBe(
      'operation_not_allowed',
    );
  });

  it('refuses when two identities bind the agent to one destination', async () => {
    const { resolver } = setup([identity({ kid: 'k1' }), identity({ id: 'second', kid: 'k2' })]);
    expect(codeOf(await resolver.resolve(request()))).toBe('ambiguous_identity');
  });

  describe('allow-list', () => {
    it('refuses a run without a user and never looks one up', async () => {
      const { resolver, getUserPrincipals } = setup();
      expect(codeOf(await resolver.resolve(request({ user: null })))).toBe('no_user');
      expect(getUserPrincipals).not.toHaveBeenCalled();
    });

    it('refuses a user in none of the allowed groups, users or roles', async () => {
      const { resolver } = setup(undefined, [
        { principalType: PrincipalType.USER, principalId: 'u2' },
        { principalType: PrincipalType.ROLE, principalId: 'USER' },
        { principalType: PrincipalType.GROUP, principalId: 'sales' },
        { principalType: PrincipalType.PUBLIC },
      ]);
      expect(codeOf(await resolver.resolve(request({ user: { id: 'u2' } })))).toBe(
        'user_not_allowed',
      );
    });

    it('reflects a group change on the next call', async () => {
      let principals = memberOfBuyers;
      const { resolver } = setup(undefined, [], {
        getUserPrincipals: async () => principals,
      });
      expect(codeOf(await resolver.resolve(request()))).toBe('ok');
      principals = memberOfBuyers.filter((p) => p.principalType !== PrincipalType.GROUP);
      expect(codeOf(await resolver.resolve(request()))).toBe('user_not_allowed');
    });

    it.each([
      [{ type: 'user', id: 'u1' }],
      [{ type: 'role', id: 'USER' }],
      [{ type: 'group', id: 'buyers' }],
    ])('allows a user matched by %o', async (entry) => {
      const { resolver } = setup([identity({ allow: [entry] })]);
      expect(codeOf(await resolver.resolve(request()))).toBe('ok');
    });

    it('does not let a principal of one type match an entry of another', async () => {
      const { resolver } = setup([identity({ allow: [{ type: 'user', id: 'buyers' }] })]);
      expect(codeOf(await resolver.resolve(request()))).toBe('user_not_allowed');
    });

    it('checks the user before loading the key', async () => {
      const { resolver, loadKey } = setup(undefined, []);
      expect(codeOf(await resolver.resolve(request()))).toBe('user_not_allowed');
      expect(loadKey).not.toHaveBeenCalled();
    });
  });

  describe('keys', () => {
    it('loads each identity key once and reuses the signer', async () => {
      const { resolver, loadKey } = setup();
      const first = await resolver.resolve(request());
      const second = await resolver.resolve(request());
      expect(loadKey).toHaveBeenCalledTimes(1);
      expect(first.ok && second.ok && first.value.signer).toBe(second.ok && second.value.signer);
    });

    it('reports a missing key and tries again on the next call', async () => {
      const loadKey = jest
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          error: {
            code: 'key_unavailable',
            message: 'purchasing: environment variable GM_KEY is empty or unset',
          },
        })
        .mockResolvedValueOnce({ ok: true, value: key });
      const { resolver } = setup(undefined, undefined, { loadKey });

      const failed = await resolver.resolve(request());
      expect(!failed.ok && failed.error).toEqual({
        code: 'key_unavailable',
        message: 'purchasing: environment variable GM_KEY is empty or unset',
      });
      expect(codeOf(await resolver.resolve(request()))).toBe('ok');
      expect(loadKey).toHaveBeenCalledTimes(2);
    });
  });

  it('lists the identities bound to an agent', () => {
    const { resolver } = setup([
      identity(),
      identity({ id: 'other', domain: 'other.example.com', agents: ['agent_other'] }),
    ]);
    expect(resolver.identitiesFor('agent_buyer').map((i) => i.id)).toEqual(['purchasing']);
    expect(resolver.identitiesFor('agent_nobody')).toEqual([]);
  });

  it('refuses to start on a config that fails the schema', () => {
    expect(() =>
      createGroundmarkResolver({
        config: { identities: [identity({ allow: [{ type: 'public' }] })] },
        getUserPrincipals: async () => [],
      }),
    ).toThrow();
  });

  it('treats an absent section as no identities', async () => {
    const resolver = createGroundmarkResolver({
      config: undefined,
      getUserPrincipals: async () => [],
    });
    expect(codeOf(await resolver.resolve(request()))).toBe('no_identity');
  });
});
