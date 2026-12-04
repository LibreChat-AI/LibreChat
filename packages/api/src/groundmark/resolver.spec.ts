import { generateKeyPairSync } from 'node:crypto';
import { PrincipalType } from 'librechat-data-provider';
import type { GroundmarkPrincipal, GroundmarkResolverDeps } from './resolver';
import { createGroundmarkResolver, matchesOperation } from './resolver';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const U1 = '665f1c2e9b1d4a0012ab34e1';
const U2 = '665f1c2e9b1d4a0012ab34e3';
const BUYERS = '665f1c2e9b1d4a0012ab34e2';

const key = generateKeyPairSync('ed25519').privateKey;

const identity = (overrides: Record<string, unknown> = {}) => ({
  id: 'purchasing',
  domain: 'agent.example.com',
  keyEnv: 'GM_KEY',
  agents: ['agent_buyer'],
  allow: [{ type: 'group', id: BUYERS }],
  audiences: [{ domain: 'supplier.example.com' }],
  ...overrides,
});

/** Principals as getUserPrincipals reports them for user U1, in group BUYERS, role USER. */
const memberOfBuyers: GroundmarkPrincipal[] = [
  { principalType: PrincipalType.USER, principalId: { toString: () => U1 } },
  { principalType: PrincipalType.ROLE, principalId: 'USER' },
  { principalType: PrincipalType.GROUP, principalId: { toString: () => BUYERS } },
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
  user: { id: U1 },
  method: 'GET',
  url: 'https://supplier.example.com/agent/orders?status=open',
  operation: 'listOrders',
  ...overrides,
});

const codeOf = (result: { ok: true } | { ok: false; error: { code: string } }) =>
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
      userId: U1,
      role: undefined,
      idOnTheSource: undefined,
    });
  });

  it('passes a known external id, so Entra group memberships are found', async () => {
    const { resolver, getUserPrincipals } = setup();
    await resolver.resolve(request({ user: { id: U1, idOnTheSource: 'entra-oid' } }));
    expect(getUserPrincipals).toHaveBeenCalledWith({
      userId: U1,
      role: undefined,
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

  describe('operations', () => {
    const limited = () =>
      setup([
        identity({
          audiences: [
            {
              domain: 'supplier.example.com',
              operations: ['GET /agent/orders', 'POST /agent/orders/{id}/notes'],
            },
          ],
        }),
      ]);

    it('signs a listed method and path, whatever the operationId says', async () => {
      const { resolver } = limited();
      expect(codeOf(await resolver.resolve(request({ operation: 'anything' })))).toBe('ok');
      expect(
        codeOf(
          await resolver.resolve(
            request({ method: 'post', url: 'https://supplier.example.com/agent/orders/42/notes' }),
          ),
        ),
      ).toBe('ok');
    });

    it('refuses a destructive request relabelled with an allowed operationId', async () => {
      const { resolver } = limited();
      const result = await resolver.resolve(
        request({
          operation: 'listOrders',
          method: 'DELETE',
          url: 'https://supplier.example.com/agent/orders/42',
        }),
      );
      expect(codeOf(result)).toBe('operation_not_allowed');
    });

    it.each([
      ['another method on a listed path', 'POST', '/agent/orders'],
      ['a longer path', 'GET', '/agent/orders/42'],
      ['a trailing slash', 'GET', '/agent/orders/'],
      ['an empty parameter', 'POST', '/agent/orders//notes'],
      ['a parameter that climbs out', 'POST', '/agent/orders/../admin/notes'],
      ['a parameter spanning segments', 'POST', '/agent/orders/1/2/notes'],
    ])('refuses %s', async (_label, method, path) => {
      const { resolver } = limited();
      const result = await resolver.resolve(
        request({ method, url: `https://supplier.example.com${path}` }),
      );
      expect(codeOf(result)).toBe('operation_not_allowed');
    });

    it('matches segment by segment, with {name} matching one segment', () => {
      const op = { method: 'GET' as const, path: '/v1/orders/{id}' };
      expect(matchesOperation(op, 'get', '/v1/orders/A%2FB')).toBe(true);
      expect(matchesOperation(op, 'GET', '/v1/orders')).toBe(false);
      expect(matchesOperation(op, 'GET', '/V1/orders/1')).toBe(false);
      expect(matchesOperation(op, 'HEAD', '/v1/orders/1')).toBe(false);
    });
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
        { principalType: PrincipalType.USER, principalId: U2 },
        { principalType: PrincipalType.ROLE, principalId: 'USER' },
        { principalType: PrincipalType.GROUP, principalId: 'sales' },
        { principalType: PrincipalType.PUBLIC },
      ]);
      expect(codeOf(await resolver.resolve(request({ user: { id: U2 } })))).toBe(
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

    it('reads the current role at every call, so a revoked role stops signing', async () => {
      let role = 'BUYER';
      const getUserPrincipals = jest.fn(async () => [
        { principalType: PrincipalType.USER, principalId: U1 },
        { principalType: PrincipalType.ROLE, principalId: role },
      ]);
      const { resolver } = setup([identity({ allow: [{ type: 'role', id: 'BUYER' }] })], [], {
        getUserPrincipals,
      });
      expect(codeOf(await resolver.resolve(request()))).toBe('ok');
      role = 'USER';
      expect(codeOf(await resolver.resolve(request()))).toBe('user_not_allowed');
      expect(getUserPrincipals).toHaveBeenLastCalledWith(
        expect.objectContaining({ role: undefined }),
      );
    });

    it.each([
      [{ type: 'user', id: U1 }],
      [{ type: 'role', id: 'USER' }],
      [{ type: 'group', id: BUYERS }],
    ])('allows a user matched by %o', async (entry) => {
      const { resolver } = setup([identity({ allow: [entry] })]);
      expect(codeOf(await resolver.resolve(request()))).toBe('ok');
    });

    it('does not let a principal of one type match an entry of another', async () => {
      const { resolver } = setup([identity({ allow: [{ type: 'user', id: BUYERS }] })]);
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

  it('reports a failing key loader without passing its message on', async () => {
    const loadKey = jest.fn().mockRejectedValue(new Error('KMS said: token=secret-abc'));
    const { resolver } = setup(undefined, undefined, { loadKey });
    const result = await resolver.resolve(request());
    expect(!result.ok && result.error).toEqual({
      code: 'key_unavailable',
      message: 'purchasing: key not loaded',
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

describe('Groundmark resolver ids', () => {
  it('uses the saved agent bindings for an agent in an added conversation', async () => {
    const { resolver } = setup();
    expect(codeOf(await resolver.resolve(request({ agentId: 'agent_buyer____1' })))).toBe('ok');
    expect(resolver.identitiesFor('agent_buyer____1').map(({ id }) => id)).toEqual(['purchasing']);
  });

  it('still binds nothing to an ephemeral agent', async () => {
    const { resolver } = setup();
    expect(
      codeOf(await resolver.resolve(request({ agentId: 'openAI__gpt-4o___GPT-4o____1' }))),
    ).toBe('no_identity');
  });

  it('matches user and group ids written in uppercase', async () => {
    const asUser = setup([identity({ allow: [{ type: 'user', id: U1.toUpperCase() }] })]);
    expect(codeOf(await asUser.resolver.resolve(request()))).toBe('ok');
    const asGroup = setup([identity({ allow: [{ type: 'group', id: BUYERS.toUpperCase() }] })]);
    expect(codeOf(await asGroup.resolver.resolve(request()))).toBe('ok');
  });

  it('keeps role names case-sensitive', async () => {
    const { resolver } = setup([identity({ allow: [{ type: 'role', id: 'user' }] })]);
    expect(codeOf(await resolver.resolve(request()))).toBe('user_not_allowed');
  });
});

describe('Groundmark resolver permits (tool loading)', () => {
  const limited = (operations: string[]) =>
    setup([identity({ audiences: [{ domain: 'supplier.example.com', operations }] })]);
  const tool = (method: string, path: string) =>
    request({ method, url: new URL(path, 'https://supplier.example.com').href });

  it('treats a spec path template as matching any value', async () => {
    const { resolver } = limited(['GET /orders/{id}', 'GET /orders/open']);
    expect(codeOf(await resolver.permits(tool('GET', '/orders/{orderId}')))).toBe('ok');
    expect(codeOf(await resolver.permits(tool('GET', '/orders/{status}')))).toBe('ok');
  });

  it('still refuses a tool no allowed operation could match', async () => {
    const { resolver } = limited(['GET /orders/{id}']);
    expect(codeOf(await resolver.permits(tool('DELETE', '/orders/{id}')))).toBe(
      'operation_not_allowed',
    );
    expect(codeOf(await resolver.permits(tool('GET', '/invoices/{id}')))).toBe(
      'operation_not_allowed',
    );
  });

  it('takes principals from the caller and loads no key', async () => {
    const { resolver, getUserPrincipals, loadKey } = setup();
    expect(codeOf(await resolver.permits(request(), memberOfBuyers))).toBe('ok');
    expect(codeOf(await resolver.permits(request(), []))).toBe('user_not_allowed');
    expect(getUserPrincipals).not.toHaveBeenCalled();
    expect(loadKey).not.toHaveBeenCalled();
  });

  it('keeps a tool whose segment embeds a template, if a filled-in value is allowed', async () => {
    const { resolver } = limited(['GET /orders/prefix-open']);
    expect(codeOf(await resolver.permits(tool('GET', '/orders/prefix-{id}')))).toBe('ok');
    expect(codeOf(await resolver.permits(tool('GET', '/orders/{a}-{b}')))).toBe('ok');
    expect(codeOf(await resolver.permits(tool('GET', '/orders/other-{id}')))).toBe(
      'operation_not_allowed',
    );
    expect(codeOf(await resolver.permits(tool('GET', '/orders/prefix-{id}.json')))).toBe(
      'operation_not_allowed',
    );
  });

  it('only lets a template stand in when loading tools, never when signing', async () => {
    const { resolver } = limited(['GET /orders/open']);
    const literal = request({ url: 'https://supplier.example.com/orders/%7Bstatus%7D' });
    expect(codeOf(await resolver.resolve(literal))).toBe('operation_not_allowed');
  });
});
