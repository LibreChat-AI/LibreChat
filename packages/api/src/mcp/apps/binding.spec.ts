import type { MCPAppBindingSubject } from './binding';
import { createMCPAppBindingCodec } from './binding';
import { withSecretMarks } from '../sealed';
import { markSecret } from '../mark';

const url = 'https://mcp.example.com/mcp';
const subject = (change: Partial<MCPAppBindingSubject> = {}): MCPAppBindingSubject => ({
  userId: 'viewer',
  serverName: 'warehouse',
  connectionTarget: {
    connectionOwner: 'operator',
    serverConfig: { type: 'streamable-http', url, source: 'yaml' },
  },
  runtimeTarget: { type: 'streamable-http', url },
  ...change,
});
const codec = createMCPAppBindingCodec('secret');

describe('a codec with a new secret and the one before it', () => {
  const earlier = codec.create(subject());
  const both = createMCPAppBindingCodec('new', 'secret');

  it('makes bindings with the new one and accepts those of either', () => {
    const current = both.create(subject());
    expect(createMCPAppBindingCodec('new').verify(current, subject())).toBe(true);
    expect(codec.verify(current, subject())).toBe(false);
    expect(both.verify(current, subject())).toBe(true);
    expect(both.verify(earlier, subject())).toBe(true);
    expect(both.verify(earlier, subject({ userId: 'other' }))).toBe(false);
    expect(both.verify(createMCPAppBindingCodec('else').create(subject()), subject())).toBe(false);
  });

  it('knows a server by the identity that consents were stored with, and stores the new one', () => {
    expect(both.identify(subject())).toEqual([
      ...createMCPAppBindingCodec('new').identify(subject()),
      ...codec.identify(subject()),
    ]);
  });

  it('needs at least one', () => {
    expect(() => createMCPAppBindingCodec()).toThrow('AGENT_SIGNING_KEY or JWT_SECRET');
  });
});

describe('a server with a stored credential', () => {
  const held = (key: string, stored?: string) =>
    subject({
      connectionTarget: {
        connectionOwner: 'principal',
        serverConfig: {
          type: 'streamable-http',
          url,
          source: 'user',
          dbId: 'db-1',
          apiKey: { source: 'admin', authorization_type: 'bearer', key },
          ...(stored && { secretMarks: { apiKey: markSecret(stored) } }),
        },
      },
    });
  const sealed = (stored: string) => {
    const { connectionTarget } = held('', stored);
    const { serverConfig } = connectionTarget;
    const { secretMarks } = serverConfig;
    return subject({
      connectionTarget: {
        ...connectionTarget,
        serverConfig: { ...withSecretMarks(serverConfig), secretMarks },
      },
    });
  };

  it('is still known by a binding and an identity made from the credential itself', () => {
    const before = held('key');
    expect(codec.verify(codec.create(before), held('key', 'stored'))).toBe(true);
    expect(codec.identify(held('key', 'stored'))).toContain(codec.identify(before)[0]);
    expect(codec.verify(codec.create(before), held('other', 'replaced'))).toBe(false);
    expect(codec.identify(held('other', 'replaced'))).not.toContain(codec.identify(before)[0]);
  });

  it('is the same one in a process that cannot open the credential', () => {
    const binding = codec.create(sealed('stored'));
    expect(binding).toBe(codec.create(held('key', 'stored')));
    expect(codec.identify(sealed('stored'))[0]).toBe(codec.identify(held('key', 'stored'))[0]);
    expect(codec.verify(binding, held('key', 'stored'))).toBe(true);
    expect(codec.verify(binding, held('other', 'replaced'))).toBe(false);
  });
});

describe('the identity of a server', () => {
  it('stays the same, and is another with another secret', () => {
    expect(codec.identify(subject())).toHaveLength(1);
    expect(codec.identify(subject())).toEqual(codec.identify(subject()));
    expect(createMCPAppBindingCodec('other').identify(subject())).not.toEqual(
      codec.identify(subject()),
    );
  });

  it('opens nothing: it is no binding and no part of one', () => {
    const [identity] = codec.identify(subject());
    expect(codec.verify(identity, subject())).toBe(false);
    expect(codec.verify(`v1.${identity}`, subject())).toBe(false);
    expect(codec.create(subject())).not.toContain(identity);
  });

  it.each<[string, Partial<MCPAppBindingSubject>]>([
    ['person', { userId: 'other' }],
    ['tenant', { tenantId: 'other' }],
    ['name', { serverName: 'other' }],
    ['address', { runtimeTarget: { type: 'streamable-http', url: `${url}/2` } }],
    [
      'configuration',
      {
        connectionTarget: {
          connectionOwner: 'principal',
          serverConfig: { type: 'streamable-http', url: `${url}/2`, source: 'user' },
        },
      },
    ],
  ])('changes with the %s', (_what, change) => {
    expect(codec.identify(subject(change))).not.toEqual(codec.identify(subject()));
  });
});
