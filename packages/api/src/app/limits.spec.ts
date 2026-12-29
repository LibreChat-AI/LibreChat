import { rateLimitSchema } from 'librechat-data-provider';
import { logger, AppService } from '@librechat/data-schemas';
import { checkRangeSettings } from '../middleware/range';
import { performStartupChecks } from './checks';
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

describe('checkRangeSettings', () => {
  const warnings = (env: NodeJS.ProcessEnv) => {
    const warn = jest.spyOn(logger, 'warn').mockReturnValue(logger);
    checkRangeSettings(env);
    const lines = warn.mock.calls.map(([line]) => line);
    warn.mockRestore();
    return lines;
  };

  it.each([
    ['IPV6_RANGE_SIGN_IN_FACTOR', 'off', 10],
    ['IPV6_RANGE_SIGN_IN_FACTOR', '-1', 10],
    ['IPV6_RANGE_ACCOUNT_FACTOR', '0.5', 0],
    ['IPV6_RANGE_PREFIX', '/64', 56],
    ['IPV6_RANGE_PREFIX', '47', 56],
  ])('names %s when its value is %j', (name, value, fallback) => {
    expect(warnings({ [name]: value })).toEqual([
      `[rateLimits] The value of ${name} is not understood. The default ${fallback} applies.`,
    ]);
  });

  it('says nothing about values it understands or that are not set', () => {
    expect(warnings({})).toEqual([]);
    expect(
      warnings({
        IPV6_RANGE_PREFIX: ' 64 ',
        IPV6_RANGE_SIGN_IN_FACTOR: 'False',
        IPV6_RANGE_ACCOUNT_FACTOR: '',
      }),
    ).toEqual([]);
  });
});

describe('range settings at startup', () => {
  const original = process.env;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    process.env = { ...original, IPV6_RANGE_PREFIX: '65', IPV6_RANGE_SIGN_IN_FACTOR: 'off' };
    delete process.env.IPV6_RANGE_ACCOUNT_FACTOR;
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('no RAG API'));
    warn = jest.spyOn(logger, 'warn').mockReturnValue(logger);
  });

  afterEach(() => {
    process.env = original;
    jest.restoreAllMocks();
  });

  const warned = () =>
    warn.mock.calls
      .map(([line]) => String(line).match(/IPV6_RANGE_\w+/)?.[0])
      .filter((name) => name !== undefined);

  it('names every variable that is not understood, also without a librechat.yaml', async () => {
    await performStartupChecks();
    expect(warned()).toEqual(['IPV6_RANGE_PREFIX', 'IPV6_RANGE_SIGN_IN_FACTOR']);
  });

  it('checks after librechat.yaml has replaced what it sets', async () => {
    const rateLimits = rateLimitSchema.parse({ ipv6Range: { signInFactor: 3 } });
    const config = { rateLimits };
    await performStartupChecks(await AppService({ config }));
    expect(warned()).toEqual(['IPV6_RANGE_PREFIX']);
  });
});
