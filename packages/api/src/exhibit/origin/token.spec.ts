import type { ViewTokens, ViewGrant } from './token';
import { createViewTokens } from './token';

const HOUR = 3_600_000;
const START = Date.UTC(2030, 0, 1, 10, 20);
const key = 'a1'.repeat(32);
const otherKey = 'b2'.repeat(32);
const grant: ViewGrant = { artifactId: 'artifact_1', version: 3, tenantId: 'acme' };

const create = (current?: string, previous?: string): ViewTokens => {
  const tokens = createViewTokens({ current, previous });
  if (!tokens) {
    throw new Error('expected a usable key');
  }
  return tokens;
};

describe('createViewTokens', () => {
  it('gives back what was signed, with and without a tenant', () => {
    const tokens = create(key);
    expect(tokens.verify(tokens.sign(grant).token)).toEqual(grant);
    const plain = { artifactId: 'artifact_1', version: 1 };
    expect(tokens.verify(tokens.sign(plain).token)).toEqual(plain);
  });

  it('expires on a full hour, one to two hours later', () => {
    const tokens = create(key);
    const { token, expiresAt } = tokens.sign(grant, START);
    expect(expiresAt).toEqual(new Date(Date.UTC(2030, 0, 1, 12)));
    expect(tokens.verify(token, expiresAt.getTime() - 1)).toEqual(grant);
    expect(tokens.verify(token, expiresAt.getTime())).toBeUndefined();
  });

  it('repeats the same address within the hour, on every replica', () => {
    const first = create(key).sign(grant, START).token;
    expect(create(key).sign(grant, START + 30 * 60_000).token).toBe(first);
    expect(create(key).sign(grant, START + HOUR).token).not.toBe(first);
  });

  it('refuses a changed payload, a changed signature and another key', () => {
    const tokens = create(key);
    const { token } = tokens.sign(grant);
    const [payload, signature] = token.split('.');
    const wider = Buffer.from(
      JSON.stringify(['artifact_2', 3, Date.now() + HOUR, 'acme']),
    ).toString('base64url');
    expect(tokens.verify(`${wider}.${signature}`)).toBeUndefined();
    expect(tokens.verify(`${payload}.${'A'.repeat(43)}`)).toBeUndefined();
    expect(create(otherKey).verify(token)).toBeUndefined();
  });

  it.each(['', '.', 'a.b', 'a'.repeat(5000), `${'a'.repeat(2000)}.${'b'.repeat(43)}`])(
    'refuses text that is not a token',
    (token) => {
      expect(create(key).verify(token)).toBeUndefined();
    },
  );

  it('accepts the previous key after a rotation and signs with the new one', () => {
    const before = create(key).sign(grant).token;
    const rotated = create(otherKey, key);
    expect(rotated.verify(before)).toEqual(grant);
    expect(create(otherKey).verify(rotated.sign(grant).token)).toEqual(grant);
  });

  it.each([undefined, '', 'short', 'z'.repeat(64)])('is unavailable with the key %j', (current) => {
    expect(createViewTokens({ current, previous: key })).toBeUndefined();
  });
});
