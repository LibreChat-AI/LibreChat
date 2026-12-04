import { PrincipalType } from 'librechat-data-provider';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import {
  GroundmarkRefusedError,
  createGroundmarkToolFilter,
  createGroundmarkActionSigner,
} from './action';
import { buildSignatureBase } from './signature';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const { privateKey } = generateKeyPairSync('ed25519');
const KEY_ENV = 'GROUNDMARK_ACTION_SPEC_KEY';
const U1 = '665f1c2e9b1d4a0012ab34e1';
const U2 = '665f1c2e9b1d4a0012ab34e3';
const BUYERS = '665f1c2e9b1d4a0012ab34e2';

const config = () => ({
  identities: [
    {
      id: 'purchasing',
      domain: 'agent.example.com',
      keyEnv: KEY_ENV,
      agents: ['agent_buyer'],
      allow: [{ type: 'group', id: BUYERS }],
      audiences: [{ domain: 'supplier.example.com', operations: ['GET /agent/orders'] }],
    },
  ],
});

const groundmarkAction = { metadata: { auth: { type: 'groundmark' } } };
const buyers = async () => [
  { principalType: PrincipalType.USER, principalId: U1 },
  { principalType: PrincipalType.GROUP, principalId: BUYERS },
];
const request = {
  method: 'GET',
  url: 'https://supplier.example.com/agent/orders?status=open',
  headers: { 'Content-Type': 'application/json' },
  coverHeaders: [],
};

beforeAll(() => {
  process.env[KEY_ENV] = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
});

afterAll(() => {
  delete process.env[KEY_ENV];
});

describe('createGroundmarkActionSigner', () => {
  it('returns nothing for Actions with other auth types', () => {
    for (const type of ['none', 'service_http', 'oauth', undefined]) {
      expect(
        createGroundmarkActionSigner({
          action: { metadata: { auth: { type } } },
          agentId: 'agent_buyer',
          user: { id: U1 },
          config: config(),
          getUserPrincipals: buyers,
        }),
      ).toBeUndefined();
    }
  });

  it('signs for an allowed user with a signature the agent key verifies', async () => {
    const sign = createGroundmarkActionSigner({
      action: groundmarkAction,
      operation: 'listOrders',
      agentId: 'agent_buyer',
      user: { id: U1, role: 'USER' },
      config: config(),
      getUserPrincipals: buyers,
    })!;
    const added = await sign(request);

    expect(added['signature-input']).toContain(';keyid="agent.example.com";alg="ed25519"');
    const params = /^sig1=\(([^)]*)\)(.*)$/.exec(added['signature-input'])!;
    const components = params[1].split(' ').map((c) => c.slice(1, -1));
    const values = [...params[2].matchAll(/;([a-z]+)=("[^"]*"|\d+)/g)].map(
      ([, name, value]) =>
        [name, value.startsWith('"') ? value.slice(1, -1) : Number(value)] as [
          string,
          string | number,
        ],
    );
    const { base } = buildSignatureBase(request, components, values);
    const raw = Buffer.from(/^sig1=:(.*):$/.exec(added.signature)![1], 'base64');
    expect(verify(null, Buffer.from(base), createPublicKey(privateKey), raw)).toBe(true);
  });

  it('refuses a user off the allow-list with a code and no names', async () => {
    const sign = createGroundmarkActionSigner({
      action: groundmarkAction,
      operation: 'listOrders',
      agentId: 'agent_buyer',
      user: { id: U2 },
      config: config(),
      getUserPrincipals: async () => [{ principalType: PrincipalType.USER, principalId: U2 }],
    })!;

    const error = await sign(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GroundmarkRefusedError);
    expect((error as GroundmarkRefusedError).code).toBe('user_not_allowed');
    expect((error as Error).message).toBe('Groundmark signing refused (user_not_allowed)');
  });

  it('refuses a request the audience does not list, even under an allowed operationId', async () => {
    const sign = createGroundmarkActionSigner({
      action: groundmarkAction,
      operation: 'listOrders',
      agentId: 'agent_buyer',
      user: { id: U1 },
      config: config(),
      getUserPrincipals: buyers,
    })!;
    await expect(
      sign({ ...request, method: 'DELETE', url: 'https://supplier.example.com/agent/orders/42' }),
    ).rejects.toMatchObject({ code: 'operation_not_allowed' });
  });

  it('turns a failing user lookup into a code, keeping the error out of the result', async () => {
    const sign = createGroundmarkActionSigner({
      action: groundmarkAction,
      operation: 'listOrders',
      agentId: 'agent_buyer',
      user: { id: U1 },
      config: config(),
      getUserPrincipals: async () => {
        throw new Error('MongoServerError: connection to db-internal:27017 refused');
      },
    })!;
    const error = await sign(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GroundmarkRefusedError);
    expect((error as Error).message).toBe('Groundmark signing refused (lookup_failed)');
  });

  it('lets a cancellation through as it is', async () => {
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const sign = createGroundmarkActionSigner({
      action: groundmarkAction,
      operation: 'listOrders',
      agentId: 'agent_buyer',
      user: { id: U1 },
      config: config(),
      getUserPrincipals: async () => {
        throw abort;
      },
    })!;
    await expect(sign(request)).rejects.toBe(abort);
  });

  it.each([
    ['without an agent, as Assistants run', { agentId: undefined, config: config() }],
    ['without a groundmark section', { agentId: 'agent_buyer', config: undefined }],
  ])('refuses %s', async (_label, overrides) => {
    const sign = createGroundmarkActionSigner({
      action: groundmarkAction,
      operation: 'listOrders',
      user: { id: U1 },
      getUserPrincipals: buyers,
      ...overrides,
    })!;
    await expect(sign(request)).rejects.toMatchObject({ code: 'no_identity' });
  });

  it('refuses a run with no user', async () => {
    const sign = createGroundmarkActionSigner({
      action: groundmarkAction,
      operation: 'listOrders',
      agentId: 'agent_buyer',
      user: null,
      config: config(),
      getUserPrincipals: buyers,
    })!;
    await expect(sign(request)).rejects.toMatchObject({ code: 'no_user' });
  });

  it('reuses one resolver, and so one key load, per loaded config section', async () => {
    const section = config();
    const principals = jest.fn(buyers);
    const make = () =>
      createGroundmarkActionSigner({
        action: groundmarkAction,
        operation: 'listOrders',
        agentId: 'agent_buyer',
        user: { id: U1 },
        config: section,
        getUserPrincipals: principals,
      })!;
    await make()(request);
    delete process.env[KEY_ENV];
    try {
      /** A second resolver would have to read the key again, and now it is gone. */
      await expect(make()(request)).resolves.toHaveProperty('signature');
    } finally {
      process.env[KEY_ENV] = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    }
    expect(principals).toHaveBeenCalledTimes(2);
  });
});

describe('createGroundmarkToolFilter', () => {
  const groundmark = { metadata: { auth: { type: 'groundmark' } } };
  const orders = { domain: 'https://supplier.example.com', path: '/agent/orders', method: 'get' };

  it('passes Actions with other auth types without looking anything up', async () => {
    const principals = jest.fn(buyers);
    const offer = createGroundmarkToolFilter({
      agentId: 'agent_buyer',
      user: { id: U1 },
      config: config(),
      getUserPrincipals: principals,
    });
    expect(await offer({ metadata: { auth: { type: 'none' } } }, orders)).toBe(true);
    expect(principals).not.toHaveBeenCalled();
  });

  it('offers what the user may sign and hides the rest, with one principal lookup', async () => {
    const principals = jest.fn(buyers);
    const offer = createGroundmarkToolFilter({
      agentId: 'agent_buyer',
      user: { id: U1 },
      config: config(),
      getUserPrincipals: principals,
    });
    expect(await offer(groundmark, orders)).toBe(true);
    expect(await offer(groundmark, { ...orders, method: 'delete' })).toBe(false);
    expect(await offer(groundmark, { ...orders, path: '/agent/link', method: 'post' })).toBe(false);
    expect(principals).toHaveBeenCalledTimes(1);
  });

  it('hides every tool from a user off the allow-list', async () => {
    const offer = createGroundmarkToolFilter({
      agentId: 'agent_buyer',
      user: { id: U2 },
      config: config(),
      getUserPrincipals: async () => [{ principalType: PrincipalType.USER, principalId: U2 }],
    });
    expect(await offer(groundmark, orders)).toBe(false);
  });

  it.each([
    ['no agent', { agentId: undefined, user: { id: U1 }, config: config() }],
    ['no groundmark section', { agentId: 'agent_buyer', user: { id: U1 }, config: undefined }],
    ['no user', { agentId: 'agent_buyer', user: null, config: config() }],
  ])('hides Groundmark tools with %s', async (_label, overrides) => {
    const offer = createGroundmarkToolFilter({ getUserPrincipals: buyers, ...overrides });
    expect(await offer(groundmark, orders)).toBe(false);
  });

  it('hides the tool when the lookup fails, and tries again for the next one', async () => {
    const principals = jest
      .fn()
      .mockRejectedValueOnce(new Error('db down'))
      .mockImplementation(buyers);
    const offer = createGroundmarkToolFilter({
      agentId: 'agent_buyer',
      user: { id: U1 },
      config: config(),
      getUserPrincipals: principals,
    });
    expect(await offer(groundmark, orders)).toBe(false);
    expect(await offer(groundmark, orders)).toBe(true);
  });
});
