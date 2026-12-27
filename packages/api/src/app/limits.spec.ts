import { rateLimitSchema } from 'librechat-data-provider';
import { handleRateLimits } from './limits';

describe('handleRateLimits', () => {
  const original = process.env;

  beforeEach(() => {
    process.env = { ...original };
    delete process.env.IPV6_RANGE_LIMIT_FACTOR;
  });

  afterEach(() => {
    process.env = original;
  });

  it('hands the IPv6 range factor to the limiters', () => {
    handleRateLimits(rateLimitSchema.parse({ ipv6RangeFactor: 25 }));
    expect(process.env.IPV6_RANGE_LIMIT_FACTOR).toBe('25');
  });

  it('leaves the default in place without one', () => {
    handleRateLimits(rateLimitSchema.parse({}));
    expect(process.env.IPV6_RANGE_LIMIT_FACTOR).toBeUndefined();
  });

  it('refuses a factor below the limit of one address', () => {
    expect(rateLimitSchema.safeParse({ ipv6RangeFactor: 0.5 }).success).toBe(false);
  });
});
