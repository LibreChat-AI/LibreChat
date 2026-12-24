import type { MCPAppBindingSubject } from './binding';
import { createMCPAppBindingCodec } from './binding';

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
