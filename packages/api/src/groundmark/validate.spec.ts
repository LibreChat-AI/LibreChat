import { generateKeyPairSync } from 'node:crypto';
import { describeGroundmarkIdentities, validateGroundmarkAction } from './validate';
import { ed25519Thumbprint } from './signature';

const { privateKey } = generateKeyPairSync('ed25519');

const identity = (overrides: Record<string, unknown> = {}) => ({
  id: 'purchasing',
  domain: 'agent.example.com',
  keyEnv: 'GM_KEY',
  agents: ['agent_buyer'],
  allow: [{ type: 'group', id: '665f1c2e9b1d4a0012ab34e2' }],
  audiences: [{ domain: 'supplier.example.com', operations: ['GET /agent/orders'] }],
  ...overrides,
});

const spec = (url: string) =>
  JSON.stringify({
    openapi: '3.0.0',
    info: { title: 'Supplier', version: '1' },
    servers: [{ url }],
    paths: { '/agent/orders': { get: { operationId: 'listOrders', description: 'List' } } },
  });

const check = (overrides: Partial<Parameters<typeof validateGroundmarkAction>[0]> = {}) =>
  validateGroundmarkAction({
    auth: { type: 'groundmark' },
    rawSpec: spec('https://supplier.example.com'),
    agentId: 'agent_buyer',
    config: { identities: [identity()] },
    ...overrides,
  });

const codeOf = (result: ReturnType<typeof validateGroundmarkAction>) =>
  result.ok ? 'ok' : result.code;

describe('validateGroundmarkAction', () => {
  it('passes Actions with other auth types untouched', () => {
    expect(check({ auth: { type: 'service_http' }, config: undefined }).ok).toBe(true);
    expect(check({ auth: null, config: undefined }).ok).toBe(true);
  });

  it('accepts an agent bound to the spec server, naming the identity', () => {
    const result = check();
    expect(result.ok && result.identity?.id).toBe('purchasing');
  });

  it('refuses an agent with no identity', () => {
    expect(codeOf(check({ agentId: 'agent_other' }))).toBe('no_identity');
    expect(codeOf(check({ config: undefined }))).toBe('no_identity');
  });

  it('refuses a server outside the identity audiences', () => {
    expect(codeOf(check({ rawSpec: spec('https://other.example.com') }))).toBe(
      'audience_not_allowed',
    );
  });

  it('refuses a plain HTTP server', () => {
    expect(codeOf(check({ rawSpec: spec('http://supplier.example.com') }))).toBe(
      'insecure_transport',
    );
  });

  it('refuses a missing or unusable spec', () => {
    expect(codeOf(check({ rawSpec: undefined }))).toBe('invalid_spec');
    expect(codeOf(check({ rawSpec: 'not a spec' }))).toBe('invalid_spec');
  });

  it('refuses when two identities bind the agent to the server', () => {
    const config = {
      identities: [identity({ kid: 'k1' }), identity({ id: 'second', kid: 'k2' })],
    };
    expect(codeOf(check({ config }))).toBe('ambiguous_identity');
  });
});

describe('describeGroundmarkIdentities', () => {
  it('reports keyid, thumbprint and audiences, and nothing about who is allowed', async () => {
    const [summary, ...rest] = await describeGroundmarkIdentities({
      agentId: 'agent_buyer',
      config: { identities: [identity({ kid: 'k1' })] },
      loadKey: async () => ({ ok: true, value: privateKey }),
    });
    expect(rest).toEqual([]);
    expect(summary).toEqual({
      id: 'purchasing',
      domain: 'agent.example.com',
      kid: 'k1',
      keyid: 'agent.example.com#k1',
      thumbprint: ed25519Thumbprint(privateKey),
      audiences: [{ domain: 'supplier.example.com', operations: ['GET /agent/orders'] }],
    });
    expect(JSON.stringify(summary)).not.toContain('665f1c2e9b1d4a0012ab34e2');
    expect(JSON.stringify(summary)).not.toContain('GM_KEY');
  });

  it('reports a null thumbprint when the key cannot be loaded', async () => {
    const [summary] = await describeGroundmarkIdentities({
      agentId: 'agent_buyer',
      config: { identities: [identity()] },
      loadKey: async () => {
        throw new Error('gone');
      },
    });
    expect(summary.thumbprint).toBeNull();
  });

  it('lists nothing for an agent with no identity or an invalid section', async () => {
    const loadKey = jest.fn();
    expect(
      await describeGroundmarkIdentities({
        agentId: 'agent_other',
        config: { identities: [identity()] },
        loadKey,
      }),
    ).toEqual([]);
    expect(
      await describeGroundmarkIdentities({ agentId: 'agent_buyer', config: { bad: true } }),
    ).toEqual([]);
    expect(loadKey).not.toHaveBeenCalled();
  });
});
