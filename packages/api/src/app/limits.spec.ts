import { rateLimitSchema } from 'librechat-data-provider';
import { handleRateLimits } from './limits';

const names = ['IPV6_RANGE_PREFIX', 'IPV6_RANGE_SIGN_IN_FACTOR', 'IPV6_RANGE_ACCOUNT_FACTOR'];

describe('rateLimits.ipv6Range', () => {
  const original = process.env;

  beforeEach(() => {
    process.env = { ...original };
    names.forEach((name) => delete process.env[name]);
  });

  afterEach(() => {
    process.env = original;
  });

  const apply = (ipv6Range?: unknown) => {
    handleRateLimits(rateLimitSchema.parse({ ipv6Range }));
    return names.map((name) => process.env[name]);
  };

  it('hands every field to the limiters', () => {
    expect(apply({ prefix: 64, signInFactor: 25, accountFactor: 5 })).toEqual(['64', '25', '5']);
  });

  it('leaves the defaults and the environment in place for what is not set', () => {
    expect(apply()).toEqual([undefined, undefined, undefined]);
    process.env.IPV6_RANGE_PREFIX = '60';
    process.env.IPV6_RANGE_SIGN_IN_FACTOR = '3';
    expect(apply({ signInFactor: 0 })).toEqual(['60', '0', undefined]);
  });

  it.each([
    [false, 'false'],
    [0, '0'],
  ])('switches both factors off with %j, also over the environment', (value, expected) => {
    process.env.IPV6_RANGE_ACCOUNT_FACTOR = '10';
    expect(apply(value)).toEqual([undefined, expected, expected]);
  });
});
