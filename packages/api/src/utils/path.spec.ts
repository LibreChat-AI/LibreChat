import { logger } from '@librechat/data-schemas';
import { APP_PAGE_ROOTS } from 'librechat-data-provider';
import type { Logger } from '@librechat/agents';
import { getBaseHref, getBasePath, getBasePathError } from './path';

describe('getBasePath', () => {
  let originalDomainClient: string | undefined;

  beforeEach(() => {
    originalDomainClient = process.env.DOMAIN_CLIENT;
  });

  afterEach(() => {
    process.env.DOMAIN_CLIENT = originalDomainClient;
  });

  it('should return empty string when DOMAIN_CLIENT is not set', () => {
    delete process.env.DOMAIN_CLIENT;
    expect(getBasePath()).toBe('');
  });

  it('should return empty string when DOMAIN_CLIENT is root path', () => {
    process.env.DOMAIN_CLIENT = 'http://localhost:3080/';
    expect(getBasePath()).toBe('');
  });

  it('should return base path for subdirectory deployment', () => {
    process.env.DOMAIN_CLIENT = 'http://localhost:3080/librechat';
    expect(getBasePath()).toBe('/librechat');
  });

  it('should return base path without trailing slash', () => {
    process.env.DOMAIN_CLIENT = 'http://localhost:3080/librechat/';
    expect(getBasePath()).toBe('/librechat');
  });

  it('should handle nested subdirectories', () => {
    process.env.DOMAIN_CLIENT = 'http://localhost:3080/apps/librechat';
    expect(getBasePath()).toBe('/apps/librechat');
  });

  it('should handle HTTPS URLs', () => {
    process.env.DOMAIN_CLIENT = 'https://example.com/librechat';
    expect(getBasePath()).toBe('/librechat');
  });

  it('should handle URLs with query parameters', () => {
    process.env.DOMAIN_CLIENT = 'http://localhost:3080/librechat?param=value';
    expect(getBasePath()).toBe('/librechat');
  });

  it('should handle URLs with fragments', () => {
    process.env.DOMAIN_CLIENT = 'http://localhost:3080/librechat#section';
    expect(getBasePath()).toBe('/librechat');
  });

  it('should return empty string for invalid URL', () => {
    process.env.DOMAIN_CLIENT = 'not-a-valid-url';
    // Accepts (infoObject: object), return value is not used
    const loggerSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {
      return logger as unknown as Logger;
    });
    expect(getBasePath()).toBe('');
    expect(loggerSpy).toHaveBeenCalledWith(
      'Error parsing DOMAIN_CLIENT for base path:',
      expect.objectContaining({
        message: 'Invalid URL',
      }),
    );
    loggerSpy.mockRestore();
  });

  it('should handle empty string DOMAIN_CLIENT', () => {
    process.env.DOMAIN_CLIENT = '';
    expect(getBasePath()).toBe('');
  });

  it('should handle undefined DOMAIN_CLIENT', () => {
    process.env.DOMAIN_CLIENT = undefined;
    expect(getBasePath()).toBe('');
  });

  it('should handle null DOMAIN_CLIENT', () => {
    // @ts-expect-error Testing null case
    process.env.DOMAIN_CLIENT = null;
    expect(getBasePath()).toBe('');
  });

  it('should handle URLs with ports', () => {
    process.env.DOMAIN_CLIENT = 'http://localhost:8080/librechat';
    expect(getBasePath()).toBe('/librechat');
  });

  it('should handle URLs with subdomains', () => {
    process.env.DOMAIN_CLIENT = 'https://app.example.com/librechat';
    expect(getBasePath()).toBe('/librechat');
  });
});

describe('getBasePathError', () => {
  it.each(['/', '', '/librechat', '/librechat/', '/apps/librechat', '/chat.v2', '/my_app-1~x'])(
    'accepts %p',
    (pathname) => {
      expect(getBasePathError(pathname)).toBeNull();
    },
  );

  it.each([
    ['//evil.example', 'an empty segment turns the base into a protocol-relative URL'],
    ['/a//b', 'an empty segment'],
    ['/a//', 'an empty trailing segment'],
    ['/my%20app', 'a percent escape'],
    ['/a&amp;b', 'an HTML entity'],
    ['/a$&b', 'a replacement pattern'],
    ["/a'b", 'a quote'],
    ['/.hidden', 'a leading dot'],
    ['/-x', 'a leading dash'],
  ])('rejects %p (%s)', (pathname) => {
    expect(getBasePathError(pathname)).toEqual(expect.any(String));
  });

  it.each(['/api', '/API/chat', '/images', '/oauth/x', '/assets', '/c', '/login', '/share'])(
    'rejects %p, which starts with a route the app serves itself',
    (pathname) => {
      expect(getBasePathError(pathname)).toContain('serves itself');
    },
  );

  it.each(APP_PAGE_ROOTS)('rejects the client page route "/%s" as a deployment path', (root) => {
    expect(getBasePathError(`/${root}`)).not.toBeNull();
  });

  it('accepts a reserved name below the first segment', () => {
    expect(getBasePathError('/apps/api')).toBeNull();
  });
});

describe('getBaseHref', () => {
  it('is the root when DOMAIN_CLIENT is unset or has no path', () => {
    delete process.env.DOMAIN_CLIENT;
    expect(getBaseHref()).toBe('/');
    expect(getBaseHref('')).toBe('/');
    expect(getBaseHref('http://localhost:3080')).toBe('/');
    expect(getBaseHref('http://localhost:3080/')).toBe('/');
  });

  it('ends the deployment path with a slash', () => {
    expect(getBaseHref('http://localhost:3080/librechat')).toBe('/librechat/');
    expect(getBaseHref('https://example.com/apps/librechat/')).toBe('/apps/librechat/');
  });

  it('ignores a query string and fragment', () => {
    expect(getBaseHref('https://example.com/librechat?x=1#y')).toBe('/librechat/');
  });

  it('throws a descriptive error for a path that would break URL handling', () => {
    expect(() => getBaseHref('http://localhost:3080//evil.example')).toThrow(
      /Invalid DOMAIN_CLIENT path "\/\/evil\.example"/,
    );
    expect(() => getBaseHref('http://localhost:3080/api')).toThrow(/"api" is a route/);
    expect(() => getBaseHref('http://localhost:3080/my%20app')).toThrow(/my%20app/);
  });

  it('keeps URL-parser normalization out of the validated value', () => {
    // `..` collapses before validation, so it can never reach the page.
    expect(getBaseHref('http://localhost:3080/a/../librechat')).toBe('/librechat/');
  });
});
