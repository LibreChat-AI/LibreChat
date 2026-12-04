import { groundmarkConfigSchema } from './groundmark';
import { PrincipalType } from './accessPermissions';
import { configSchema } from './config';

const identity = (overrides: Record<string, unknown> = {}) => ({
  id: 'purchasing',
  domain: 'agent.cognitive-proof.com',
  keyEnv: 'GROUNDMARK_PURCHASING_KEY',
  agents: ['agent_abc123'],
  allow: [{ type: 'group', id: '665f1c2e9b1d4a0012ab34e2' }],
  audiences: [{ domain: 'supplier.example.com', operations: ['listOrders'] }],
  ...overrides,
});

const parse = (identities: unknown[]) => groundmarkConfigSchema.safeParse({ identities });

const issues = (identities: unknown[]) => {
  const result = parse(identities);
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
};

describe('groundmark config', () => {
  it('is absent unless librechat.yaml sets it', () => {
    expect(configSchema.parse({ version: '1.3.19' }).groundmark).toBeUndefined();
  });

  it('accepts a complete identity through the top-level schema', () => {
    const result = configSchema.safeParse({
      version: '1.3.19',
      groundmark: { identities: [identity()] },
    });
    expect(result.success).toBe(true);
    expect(result.data?.groundmark?.identities[0].domain).toBe('agent.cognitive-proof.com');
  });

  it('defaults to no identities', () => {
    expect(groundmarkConfigSchema.parse({})).toEqual({ identities: [] });
  });

  it('normalizes domains to lowercase without a root dot', () => {
    const result = parse([
      identity({
        domain: 'Agent.Cognitive-Proof.com.',
        audiences: [{ domain: ' SUPPLIER.example.com ' }],
      }),
    ]);
    expect(result.data?.identities[0].domain).toBe('agent.cognitive-proof.com');
    expect(result.data?.identities[0].audiences[0].domain).toBe('supplier.example.com');
  });

  it.each(['localhost', 'https://agent.example.com', 'agent.example.com/x', 'agent..example.com'])(
    'refuses %s as an agent domain',
    (domain) => {
      expect(parse([identity({ domain })]).success).toBe(false);
    },
  );

  describe('private key reference', () => {
    it('accepts a key file instead of an environment variable', () => {
      expect(
        parse([identity({ keyEnv: undefined, keyFile: '/run/secrets/groundmark.pem' })]).success,
      ).toBe(true);
    });

    it('requires exactly one of keyEnv and keyFile', () => {
      expect(issues([identity({ keyEnv: undefined })])).toContain(
        'set exactly one of keyEnv or keyFile',
      );
      expect(issues([identity({ keyFile: '/run/secrets/groundmark.pem' })])).toContain(
        'set exactly one of keyEnv or keyFile',
      );
    });

    it('refuses an inline key where a path or variable name belongs', () => {
      const pem =
        '-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEI...\n-----END PRIVATE KEY-----';
      expect(issues([identity({ keyEnv: undefined, keyFile: pem })])).toContain(
        'must be a path, not the key itself',
      );
      expect(parse([identity({ keyEnv: pem })]).success).toBe(false);
    });
  });

  describe('who may make the identity sign', () => {
    it.each([PrincipalType.USER, PrincipalType.GROUP, PrincipalType.ROLE])(
      'accepts a %s principal',
      (type) => {
        expect(parse([identity({ allow: [{ type, id: 'x' }] })]).success).toBe(true);
      },
    );

    it('refuses the public principal', () => {
      expect(parse([identity({ allow: [{ type: PrincipalType.PUBLIC }] })]).success).toBe(false);
      expect(
        parse([identity({ allow: [{ type: PrincipalType.PUBLIC, id: 'everyone' }] })]).success,
      ).toBe(false);
    });

    it('requires at least one principal, agent and audience', () => {
      expect(parse([identity({ allow: [] })]).success).toBe(false);
      expect(parse([identity({ agents: [] })]).success).toBe(false);
      expect(parse([identity({ audiences: [] })]).success).toBe(false);
    });

    it('accepts only saved agent ids', () => {
      for (const agent of ['abc123', 'openAI__gpt-4o', 'agent_abc123____1']) {
        expect(parse([identity({ agents: [agent] })]).success).toBe(false);
      }
    });
  });

  it('refuses unknown fields so a misspelled restriction is not silently ignored', () => {
    expect(parse([identity({ alow: [] })]).success).toBe(false);
    expect(
      parse([identity({ audiences: [{ domain: 'supplier.example.com', operation: ['x'] }] })])
        .success,
    ).toBe(false);
  });

  describe('key selection across identities', () => {
    it('refuses duplicate identity ids', () => {
      expect(issues([identity(), identity({ domain: 'other.example.com' })])).toContain(
        'duplicate identity id "purchasing"',
      );
    });

    it('requires a kid on every identity that shares a domain', () => {
      expect(issues([identity({ kid: 'k1' }), identity({ id: 'second' })])).toContain(
        'agent.cognitive-proof.com has more than one identity, so each needs a kid',
      );
    });

    it('refuses two identities with the same domain and kid', () => {
      expect(issues([identity({ kid: 'k1' }), identity({ id: 'second', kid: 'k1' })])).toContain(
        'another identity already uses kid k1 at agent.cognitive-proof.com',
      );
    });

    it('accepts rotated keys under distinct kids', () => {
      expect(parse([identity({ kid: 'k1' }), identity({ id: 'second', kid: 'k2' })]).success).toBe(
        true,
      );
    });
  });
});
