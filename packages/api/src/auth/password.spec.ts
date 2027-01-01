import { compareSecret, hashSecret } from './hashing';
import { checkLocalPassword } from './password';

describe('checkLocalPassword', () => {
  const password = 'correct-password';
  let hash: string;

  beforeAll(async () => {
    hash = await hashSecret(password);
  });

  it('accepts the password of a local account', async () => {
    const user = { provider: 'local', password: hash };
    expect(await checkLocalPassword(user, password, { compare: compareSecret })).toBe(true);
  });

  it.each([
    ['a wrong password', () => ({ provider: 'local', password: hash }), 'wrong-password'],
    ['no account', () => null, password],
    ['an account without a password', () => ({ provider: 'local' }), password],
    ['an account of another sign-in', () => ({ provider: 'openid', password: hash }), password],
  ])('refuses %s after one comparison', async (_name, user, candidate) => {
    const compare = jest.fn(compareSecret);
    expect(await checkLocalPassword(user(), candidate, { compare })).toBe(false);
    expect(compare).toHaveBeenCalledTimes(1);
    const [, compared] = compare.mock.calls[0];
    expect(compared).toHaveLength(hash.length);
    expect(compared.split('$')[2]).toBe(hash.split('$')[2]);
  });

  it('never accepts a match without an account', async () => {
    expect(await checkLocalPassword(null, password, { compare: async () => true })).toBe(false);
  });
});
