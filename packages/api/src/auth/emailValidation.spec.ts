jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('node:dns/promises', () => ({
  Resolver: jest.fn(),
}));
jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual('node:fs/promises');
  return { ...actual, readFile: jest.fn(actual.readFile) };
});

import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { Resolver } from 'node:dns/promises';
import { logger } from '@librechat/data-schemas';
import type { MxRecord } from 'node:dns';
import type { EmailScreeningConfig, MxResolver } from './emailValidation';
import {
  screenEmail,
  hasMailServer,
  matchesDomainList,
  screenEmailDomain,
  normalizeEmailDomain,
  loadDisposableDomains,
  parseDisposableDomains,
  checkEmailValidationConfig,
} from './emailValidation';

const mockedReadFile = readFile as jest.MockedFunction<typeof readFile>;
const MockedResolver = Resolver as unknown as jest.Mock;

let dir: string;
let fileCount = 0;

/** A fresh list file per call, so the per-path cache never answers for another test. */
function writeList(contents: string): string {
  const file = path.join(dir, `list-${++fileCount}.txt`);
  writeFileSync(file, contents);
  return file;
}

function dnsError(code: string): Error {
  return Object.assign(new Error(`query failed: ${code}`), { code });
}

type FakeAnswers = {
  mx?: () => Promise<MxRecord[]>;
  a?: () => Promise<string[]>;
  aaaa?: () => Promise<string[]>;
};

function fakeResolver({
  mx = async () => [{ exchange: 'mx.example.com', priority: 10 }],
  a = async () => {
    throw dnsError('ENODATA');
  },
  aaaa = async () => {
    throw dnsError('ENODATA');
  },
}: FakeAnswers = {}) {
  return {
    resolveMx: jest.fn(mx),
    resolve4: jest.fn(a),
    resolve6: jest.fn(aaaa),
    cancel: jest.fn(),
  };
}

const asResolver = (resolver: ReturnType<typeof fakeResolver>) => resolver as unknown as MxResolver;

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'email-validation-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe('normalizeEmailDomain', () => {
  it('lowercases, trims and drops a trailing dot', () => {
    expect(normalizeEmailDomain('  User@Example.COM. ')).toBe('example.com');
    expect(normalizeEmailDomain('Example.com..')).toBe('example.com');
  });

  it('takes the part after the last @ and drops a leading wildcard', () => {
    expect(normalizeEmailDomain('"a@b"@mail.example.com')).toBe('mail.example.com');
    expect(normalizeEmailDomain('*.example.com')).toBe('example.com');
  });

  it('converts an international domain to punycode', () => {
    expect(normalizeEmailDomain('user@münchen.de')).toBe('xn--mnchen-3ya.de');
  });

  it.each([['bad..com'], ['user@'], ['has space.com'], ['']])('refuses %p', (input) => {
    expect(normalizeEmailDomain(input)).toBeNull();
  });

  it('refuses a domain longer than 253 characters', () => {
    expect(normalizeEmailDomain(`${'a'.repeat(60)}.`.repeat(5) + 'com')).toBeNull();
  });

  it('refuses a value that is not a string', () => {
    expect(normalizeEmailDomain(undefined)).toBeNull();
    expect(normalizeEmailDomain(null)).toBeNull();
  });
});

describe('matchesDomainList', () => {
  it('matches the domain itself and its subdomains', () => {
    expect(matchesDomainList('tempmail.com', ['tempmail.com'])).toBe(true);
    expect(matchesDomainList('x.y.tempmail.com', ['tempmail.com'])).toBe(true);
  });

  it('treats a wildcard entry as the apex and its subdomains', () => {
    expect(matchesDomainList('tempmail.com', ['*.tempmail.com'])).toBe(true);
    expect(matchesDomainList('x.tempmail.com', ['*.tempmail.com'])).toBe(true);
  });

  it('matches whole labels only', () => {
    expect(matchesDomainList('nottempmail.com', ['tempmail.com'])).toBe(false);
  });

  it('matches an international entry against the punycode address domain', () => {
    expect(matchesDomainList('xn--mnchen-3ya.de', ['MÜNCHEN.de'])).toBe(true);
  });

  it('lets an operator block a whole top-level domain', () => {
    expect(matchesDomainList('anything.xyz', ['xyz'])).toBe(true);
  });

  it('matches nothing for an empty or missing list', () => {
    expect(matchesDomainList('example.com', [])).toBe(false);
    expect(matchesDomainList('example.com', undefined)).toBe(false);
    expect(matchesDomainList('example.com', null)).toBe(false);
  });
});

describe('parseDisposableDomains', () => {
  it('skips comments and blank lines and accepts CRLF', () => {
    const { domains, dropped } = parseDisposableDomains(
      '# header\r\nTempMail.com\r\n\r\n  mailinator.com  \n# trailing\n',
    );
    expect([...domains]).toEqual(['tempmail.com', 'mailinator.com']);
    expect(dropped).toBe(0);
  });

  it('drops mainstream providers, public suffixes, bare TLDs and invalid entries', () => {
    const { domains, dropped } = parseDisposableDomains(
      ['gmail.com', 'co.uk', 'com', 'bad..entry', 'tempmail.com'].join('\n'),
    );
    expect([...domains]).toEqual(['tempmail.com']);
    expect(dropped).toBe(4);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('gmail.com'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('co.uk'));
  });
});

describe('loadDisposableDomains', () => {
  it('reads each resolved path once', async () => {
    const file = writeList('tempmail.com\n');

    const first = await loadDisposableDomains(file);
    const second = await loadDisposableDomains(path.relative(process.cwd(), file));

    expect(first).toBe(second);
    expect([...first.domains]).toEqual(['tempmail.com']);
    expect(mockedReadFile).toHaveBeenCalledTimes(1);
  });

  it('resolves an empty list with the error when the file cannot be read, logging once', async () => {
    const missing = path.join(dir, 'missing.txt');

    const first = await loadDisposableDomains(missing);
    await loadDisposableDomains(missing);

    expect(first.domains.size).toBe(0);
    expect(first.error).toBeInstanceOf(Error);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});

describe('screenEmailDomain', () => {
  it.each<[string, EmailScreeningConfig | undefined]>([
    ['no config', undefined],
    ['an empty config', {}],
    ['a list file with the check off', { emailValidation: { disposable: { listFile: 'x.txt' } } }],
  ])('allows every address with %s', async (_label, config) => {
    await expect(screenEmailDomain('user@tempmail.com', config)).resolves.toBeNull();
    expect(mockedReadFile).not.toHaveBeenCalled();
  });

  it('refuses a blocked domain and its subdomains', async () => {
    const config = { blockedDomains: ['blocked.example'] };
    await expect(screenEmailDomain('a@blocked.example', config)).resolves.toBe('blocked');
    await expect(screenEmailDomain('a@mx.blocked.example', config)).resolves.toBe('blocked');
    await expect(screenEmailDomain('a@example.com', config)).resolves.toBeNull();
  });

  it('refuses a listed disposable domain and its subdomains', async () => {
    const listFile = writeList('tempmail.com\n');
    const config = { emailValidation: { checkDisposable: true, disposable: { listFile } } };

    await expect(screenEmailDomain('a@tempmail.com', config)).resolves.toBe('disposable');
    await expect(screenEmailDomain('a@x.tempmail.com', config)).resolves.toBe('disposable');
    await expect(screenEmailDomain('a@example.com', config)).resolves.toBeNull();
  });

  it('never matches a bare TLD from the list', async () => {
    const listFile = writeList('com\ntempmail.com\n');
    const config = { emailValidation: { checkDisposable: true, disposable: { listFile } } };

    await expect(screenEmailDomain('a@example.com', config)).resolves.toBeNull();
  });

  it('lets the allowed list win over the disposable list, subdomains included', async () => {
    const listFile = writeList('tempmail.com\n');
    const config = {
      emailValidation: {
        checkDisposable: true,
        disposable: { listFile, allowed: ['tempmail.com'] },
      },
    };

    await expect(screenEmailDomain('a@tempmail.com', config)).resolves.toBeNull();
    await expect(screenEmailDomain('a@x.tempmail.com', config)).resolves.toBeNull();
  });

  it('does not let the allowed list override blockedDomains', async () => {
    const listFile = writeList('tempmail.com\n');
    const config = {
      blockedDomains: ['tempmail.com'],
      emailValidation: {
        checkDisposable: true,
        disposable: { listFile, allowed: ['tempmail.com'] },
      },
    };

    await expect(screenEmailDomain('a@tempmail.com', config)).resolves.toBe('blocked');
  });

  it('skips the disposable check, logging once, when no list file is set', async () => {
    await jest.isolateModulesAsync(async () => {
      const isolated = await import('./emailValidation');
      const { logger: isolatedLogger } = await import('@librechat/data-schemas');
      const config = { emailValidation: { checkDisposable: true } };

      await expect(isolated.screenEmailDomain('a@tempmail.com', config)).resolves.toBeNull();
      await expect(isolated.screenEmailDomain('a@tempmail.com', config)).resolves.toBeNull();
      expect(isolatedLogger.error).toHaveBeenCalledTimes(1);
    });
  });

  it('allows an address without a domain', async () => {
    const config = { blockedDomains: ['example.com'] };
    await expect(screenEmailDomain('example.com', config)).resolves.toBeNull();
    await expect(screenEmailDomain(undefined, config)).resolves.toBeNull();
  });

  it('never looks up DNS, even with checkMX on', async () => {
    await screenEmailDomain('a@example.com', { emailValidation: { checkMX: true } });
    expect(MockedResolver).not.toHaveBeenCalled();
  });
});

describe('hasMailServer', () => {
  it('accepts a domain with an MX record', async () => {
    const resolver = fakeResolver();
    await expect(hasMailServer('example.com', { resolver: asResolver(resolver) })).resolves.toBe(
      true,
    );
    expect(resolver.resolve4).not.toHaveBeenCalled();
  });

  it('accepts a domain without MX that has an A record (implicit MX)', async () => {
    const resolver = fakeResolver({
      mx: async () => {
        throw dnsError('ENODATA');
      },
      a: async () => ['192.0.2.1'],
    });
    await expect(hasMailServer('example.com', { resolver: asResolver(resolver) })).resolves.toBe(
      true,
    );
  });

  it('falls back to A/AAAA when the MX answer is empty', async () => {
    const resolver = fakeResolver({ mx: async () => [], aaaa: async () => ['2001:db8::1'] });
    await expect(hasMailServer('example.com', { resolver: asResolver(resolver) })).resolves.toBe(
      true,
    );
    expect(resolver.resolve6).toHaveBeenCalledWith('example.com');
  });

  it('refuses a domain with no MX, A or AAAA record', async () => {
    const resolver = fakeResolver({
      mx: async () => {
        throw dnsError('ENODATA');
      },
    });
    await expect(hasMailServer('example.com', { resolver: asResolver(resolver) })).resolves.toBe(
      false,
    );
  });

  it('refuses a domain that does not exist', async () => {
    const resolver = fakeResolver({
      mx: async () => {
        throw dnsError('ENOTFOUND');
      },
    });
    await expect(hasMailServer('nope.example', { resolver: asResolver(resolver) })).resolves.toBe(
      false,
    );
  });

  it.each([[''], ['.']])('refuses a null MX (RFC 7505) reported as %p', async (exchange) => {
    const resolver = fakeResolver({ mx: async () => [{ exchange, priority: 0 }] });
    await expect(hasMailServer('example.com', { resolver: asResolver(resolver) })).resolves.toBe(
      false,
    );
    expect(resolver.resolve4).not.toHaveBeenCalled();
  });

  it.each([['ESERVFAIL'], ['ETIMEOUT'], ['ECONNREFUSED']])(
    'allows the domain when the lookup fails with %s',
    async (code) => {
      const resolver = fakeResolver({
        mx: async () => {
          throw dnsError(code);
        },
      });
      await expect(hasMailServer('example.com', { resolver: asResolver(resolver) })).resolves.toBe(
        true,
      );
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(code));
    },
  );

  it('allows the domain when the address fallback fails for another reason', async () => {
    const resolver = fakeResolver({
      mx: async () => {
        throw dnsError('ENODATA');
      },
      a: async () => {
        throw dnsError('ESERVFAIL');
      },
    });
    await expect(hasMailServer('example.com', { resolver: asResolver(resolver) })).resolves.toBe(
      true,
    );
  });

  describe('a lookup that never answers', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('allows the domain after the timeout and cancels the query', async () => {
      const resolver = fakeResolver({ mx: () => new Promise<MxRecord[]>(() => undefined) });

      const pending = hasMailServer('slow.example', {
        resolver: asResolver(resolver),
        timeoutMs: 1_000,
      });
      await jest.advanceTimersByTimeAsync(1_000);

      await expect(pending).resolves.toBe(true);
      expect(resolver.cancel).toHaveBeenCalledTimes(1);
    });
  });
});

describe('screenEmail', () => {
  it('does not look up DNS unless checkMX is true', async () => {
    const resolver = fakeResolver();
    await expect(
      screenEmail('a@example.com', { emailValidation: {} }, { resolver: asResolver(resolver) }),
    ).resolves.toBeNull();
    expect(resolver.resolveMx).not.toHaveBeenCalled();
  });

  it('refuses a blocked domain before looking up DNS', async () => {
    const resolver = fakeResolver();
    const config = { blockedDomains: ['example.com'], emailValidation: { checkMX: true } };

    await expect(
      screenEmail('a@example.com', config, { resolver: asResolver(resolver) }),
    ).resolves.toBe('blocked');
    expect(resolver.resolveMx).not.toHaveBeenCalled();
  });

  it('refuses a domain that cannot receive email', async () => {
    const resolver = fakeResolver({
      mx: async () => {
        throw dnsError('ENOTFOUND');
      },
    });
    await expect(
      screenEmail(
        'a@nope.example',
        { emailValidation: { checkMX: true } },
        { resolver: asResolver(resolver) },
      ),
    ).resolves.toBe('undeliverable');
  });

  it('allows a domain that can receive email', async () => {
    const resolver = fakeResolver();
    await expect(
      screenEmail(
        'a@example.com',
        { emailValidation: { checkMX: true } },
        { resolver: asResolver(resolver) },
      ),
    ).resolves.toBeNull();
    expect(resolver.resolveMx).toHaveBeenCalledWith('example.com');
  });
});

describe('checkEmailValidationConfig', () => {
  it('accepts a config without email validation', async () => {
    await expect(checkEmailValidationConfig(undefined)).resolves.toBeUndefined();
    await expect(
      checkEmailValidationConfig({ blockedDomains: ['x.com'] }),
    ).resolves.toBeUndefined();
  });

  it('refuses checkDisposable without a list file', async () => {
    await expect(
      checkEmailValidationConfig({ emailValidation: { checkDisposable: true } }),
    ).rejects.toThrow(/listFile is not set/);
  });

  it('refuses a list file that cannot be read', async () => {
    await expect(
      checkEmailValidationConfig({
        emailValidation: {
          checkDisposable: true,
          disposable: { listFile: path.join(dir, 'absent.txt') },
        },
      }),
    ).rejects.toThrow(/could not be read/);
  });

  it('refuses a list file with no usable entries', async () => {
    const listFile = writeList('# only comments\ngmail.com\nco.uk\n');
    await expect(
      checkEmailValidationConfig({
        emailValidation: { checkDisposable: true, disposable: { listFile } },
      }),
    ).rejects.toThrow(/no usable entries/);
  });

  it('checks a configured list file even while the check is off', async () => {
    await expect(
      checkEmailValidationConfig({
        emailValidation: { disposable: { listFile: path.join(dir, 'also-absent.txt') } },
      }),
    ).rejects.toThrow(/could not be read/);
  });

  it('accepts a readable list and logs how many domains it loaded', async () => {
    const listFile = writeList('tempmail.com\nmailinator.com\n');
    await expect(
      checkEmailValidationConfig({
        emailValidation: { checkDisposable: true, disposable: { listFile } },
      }),
    ).resolves.toBeUndefined();
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('Loaded 2 disposable domains'),
    );
  });
});
