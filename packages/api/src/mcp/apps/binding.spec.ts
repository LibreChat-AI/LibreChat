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

describe('the identity of a server', () => {
  it('stays the same, and is another with another secret', () => {
    expect(codec.identify(subject())).toBe(codec.identify(subject()));
    expect(createMCPAppBindingCodec('other').identify(subject())).not.toBe(
      codec.identify(subject()),
    );
  });

  it('opens nothing: it is no binding and no part of one', () => {
    const identity = codec.identify(subject());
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
    expect(codec.identify(subject(change))).not.toBe(codec.identify(subject()));
  });
});
