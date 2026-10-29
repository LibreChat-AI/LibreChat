import type { IUser } from '@librechat/data-schemas';
import type { GraphTokenResolver, GraphTokenOptions } from './graph';
import {
  containsGraphTokenPlaceholder,
  recordContainsGraphTokenPlaceholder,
  mcpOptionsContainGraphTokenPlaceholder,
  findGraphTokens,
  preProcessGraphTokens,
} from './graph';

// Mock the logger
jest.mock('@librechat/data-schemas', () => ({
  logger: {
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

// Mock the oidc module
jest.mock('./oidc', () => ({
  ...jest.requireActual('./oidc'),
  extractOpenIDTokenInfo: jest.fn(),
  isOpenIDTokenValid: jest.fn(),
}));

import { extractOpenIDTokenInfo, isOpenIDTokenValid } from './oidc';

const mockExtractOpenIDTokenInfo = extractOpenIDTokenInfo as jest.Mock;
const mockIsOpenIDTokenValid = isOpenIDTokenValid as jest.Mock;

describe('Graph Token Utilities', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('containsGraphTokenPlaceholder', () => {
    it('should return true when string contains the placeholder', () => {
      const value = 'Bearer {{LIBRECHAT_GRAPH_ACCESS_TOKEN}}';
      expect(containsGraphTokenPlaceholder(value)).toBe(true);
    });

    it('should return false when string does not contain the placeholder', () => {
      const value = 'Bearer some-static-token';
      expect(containsGraphTokenPlaceholder(value)).toBe(false);
    });

    it('should return false for empty string', () => {
      expect(containsGraphTokenPlaceholder('')).toBe(false);
    });

    it('should return false for non-string values', () => {
      expect(containsGraphTokenPlaceholder(123 as unknown as string)).toBe(false);
      expect(containsGraphTokenPlaceholder(null as unknown as string)).toBe(false);
      expect(containsGraphTokenPlaceholder(undefined as unknown as string)).toBe(false);
    });

    it('should detect placeholder in the middle of a string', () => {
      const value = 'prefix-{{LIBRECHAT_GRAPH_ACCESS_TOKEN}}-suffix';
      expect(containsGraphTokenPlaceholder(value)).toBe(true);
    });
  });

  describe('recordContainsGraphTokenPlaceholder', () => {
    it('should return true when any value contains the placeholder', () => {
      const record = {
        Authorization: 'Bearer {{LIBRECHAT_GRAPH_ACCESS_TOKEN}}',
        'Content-Type': 'application/json',
      };
      expect(recordContainsGraphTokenPlaceholder(record)).toBe(true);
    });

    it('should return false when no value contains the placeholder', () => {
      const record = {
        Authorization: 'Bearer static-token',
        'Content-Type': 'application/json',
      };
      expect(recordContainsGraphTokenPlaceholder(record)).toBe(false);
    });

    it('should return false for undefined record', () => {
      expect(recordContainsGraphTokenPlaceholder(undefined)).toBe(false);
    });

    it('should return false for null record', () => {
      expect(recordContainsGraphTokenPlaceholder(null as unknown as Record<string, string>)).toBe(
        false,
      );
    });

    it('should return false for empty record', () => {
      expect(recordContainsGraphTokenPlaceholder({})).toBe(false);
    });

    it('should return false for non-object values', () => {
      expect(
        recordContainsGraphTokenPlaceholder('string' as unknown as Record<string, string>),
      ).toBe(false);
    });
  });

  describe('mcpOptionsContainGraphTokenPlaceholder', () => {
    it('should return true when url contains the placeholder', () => {
      const options = {
        url: 'https://api.example.com?token={{LIBRECHAT_GRAPH_ACCESS_TOKEN}}',
      };
      expect(mcpOptionsContainGraphTokenPlaceholder(options)).toBe(true);
    });

    it('should return true when headers contain the placeholder', () => {
      const options = {
        headers: {
          Authorization: 'Bearer {{LIBRECHAT_GRAPH_ACCESS_TOKEN}}',
        },
      };
      expect(mcpOptionsContainGraphTokenPlaceholder(options)).toBe(true);
    });

    it('should return true when env contains the placeholder', () => {
      const options = {
        env: {
          GRAPH_TOKEN: '{{LIBRECHAT_GRAPH_ACCESS_TOKEN}}',
        },
      };
      expect(mcpOptionsContainGraphTokenPlaceholder(options)).toBe(true);
    });

    it('should return false when no field contains the placeholder', () => {
      const options = {
        url: 'https://api.example.com',
        headers: { Authorization: 'Bearer static-token' },
        env: { API_KEY: 'some-key' },
      };
      expect(mcpOptionsContainGraphTokenPlaceholder(options)).toBe(false);
    });

    it('should return false for empty options', () => {
      expect(mcpOptionsContainGraphTokenPlaceholder({})).toBe(false);
    });
  });

  describe('preProcessGraphTokens', () => {
    const mockUser: Partial<IUser> = {
      id: 'user-123',
      provider: 'openid',
    };

    const mockGraphTokenResolver: GraphTokenResolver = jest.fn().mockResolvedValue({
      access_token: 'resolved-graph-token',
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'https://graph.microsoft.com/.default',
    });

    const graphOptions: GraphTokenOptions = {
      user: mockUser as Partial<IUser> as IUser,
      graphTokenResolver: mockGraphTokenResolver,
    };

    beforeEach(() => {
      mockExtractOpenIDTokenInfo.mockReturnValue({ accessToken: 'access-token' });
      mockIsOpenIDTokenValid.mockReturnValue(true);
    });

    it('should return options unchanged when no placeholders present', async () => {
      const options = {
        url: 'https://api.example.com',
        headers: { Authorization: 'Bearer static-token' },
        env: { API_KEY: 'some-key' },
      };
      const result = await preProcessGraphTokens(options, graphOptions);
      expect(result).toEqual(options);
    });

    it('should resolve placeholder in url', async () => {
      const options = {
        url: 'https://api.example.com?token={{LIBRECHAT_GRAPH_ACCESS_TOKEN}}',
      };
      const result = await preProcessGraphTokens(options, graphOptions);
      expect(result.url).toBe('https://api.example.com?token=resolved-graph-token');
    });

    it('should resolve placeholder in headers', async () => {
      const options = {
        headers: {
          Authorization: 'Bearer {{LIBRECHAT_GRAPH_ACCESS_TOKEN}}',
          'Content-Type': 'application/json',
        },
      };
      const result = await preProcessGraphTokens(options, graphOptions);
      expect(result.headers).toEqual({
        Authorization: 'Bearer resolved-graph-token',
        'Content-Type': 'application/json',
      });
    });

    it('should resolve placeholder in env', async () => {
      const options = {
        env: {
          GRAPH_TOKEN: '{{LIBRECHAT_GRAPH_ACCESS_TOKEN}}',
          OTHER_VAR: 'static-value',
        },
      };
      const result = await preProcessGraphTokens(options, graphOptions);
      expect(result.env).toEqual({
        GRAPH_TOKEN: 'resolved-graph-token',
        OTHER_VAR: 'static-value',
      });
    });

    it('should resolve placeholders in all fields simultaneously', async () => {
      const options = {
        url: 'https://api.example.com?token={{LIBRECHAT_GRAPH_ACCESS_TOKEN}}',
        headers: {
          Authorization: 'Bearer {{LIBRECHAT_GRAPH_ACCESS_TOKEN}}',
        },
        env: {
          GRAPH_TOKEN: '{{LIBRECHAT_GRAPH_ACCESS_TOKEN}}',
        },
      };
      const result = await preProcessGraphTokens(options, graphOptions);
      expect(result.url).toBe('https://api.example.com?token=resolved-graph-token');
      expect(result.headers).toEqual({
        Authorization: 'Bearer resolved-graph-token',
      });
      expect(result.env).toEqual({
        GRAPH_TOKEN: 'resolved-graph-token',
      });
    });

    it('should not mutate the original options object', async () => {
      const options = {
        url: 'https://api.example.com?token={{LIBRECHAT_GRAPH_ACCESS_TOKEN}}',
        headers: {
          Authorization: 'Bearer {{LIBRECHAT_GRAPH_ACCESS_TOKEN}}',
        },
      };
      const originalUrl = options.url;
      const originalAuth = options.headers.Authorization;

      await preProcessGraphTokens(options, graphOptions);

      expect(options.url).toBe(originalUrl);
      expect(options.headers.Authorization).toBe(originalAuth);
    });

    it('should preserve additional properties in generic type', async () => {
      const options = {
        url: 'https://api.example.com?token={{LIBRECHAT_GRAPH_ACCESS_TOKEN}}',
        customProperty: 'custom-value',
        anotherProperty: 42,
      };
      const result = await preProcessGraphTokens(options, graphOptions);
      expect(result.customProperty).toBe('custom-value');
      expect(result.anotherProperty).toBe(42);
      expect(result.url).toBe('https://api.example.com?token=resolved-graph-token');
    });

    it('makes one token for all places, with the scopes of the caller', async () => {
      const options = {
        args: ['--one={{LIBRECHAT_GRAPH_ACCESS_TOKEN}}', '--two={{LIBRECHAT_GRAPH_ACCESS_TOKEN}}'],
        headers: {
          both: '{{LIBRECHAT_GRAPH_ACCESS_TOKEN}} {{LIBRECHAT_GRAPH_ACCESS_TOKEN}}',
          number: 123 as unknown as string,
        },
      };
      jest.mocked(mockGraphTokenResolver).mockClear();
      const result = await preProcessGraphTokens(options, { ...graphOptions, scopes: 'Mail.Read' });
      expect(result).toEqual({
        args: ['--one=resolved-graph-token', '--two=resolved-graph-token'],
        headers: { both: 'resolved-graph-token resolved-graph-token', number: 123 },
      });
      expect(jest.mocked(mockGraphTokenResolver).mock.calls).toEqual([
        [mockUser, 'access-token', 'Mail.Read', true, undefined, undefined, {}],
      ]);
    });

    const token = 'x {{LIBRECHAT_GRAPH_ACCESS_TOKEN}}';
    const password: GraphTokenOptions = { ...graphOptions, user: { provider: 'local' } as IUser };

    it.each<[string, GraphTokenOptions]>([
      ['has a password account', password],
      ['is nobody', { graphTokenResolver: mockGraphTokenResolver }],
    ])('leaves the headers out when the person %s', async (_who, who) => {
      jest.mocked(mockGraphTokenResolver).mockClear();
      const headers = { graph: token, other: 'stays' };
      expect(await preProcessGraphTokens({ headers, oauth_headers: headers }, who)).toEqual({
        headers: { other: 'stays' },
        oauth_headers: { other: 'stays' },
      });
      expect(mockGraphTokenResolver).not.toHaveBeenCalled();
    });

    it.each([
      ['address', { url: token }],
      ['argument', { args: [token] }],
      ['variable of a process', { env: { TOKEN: token } }],
      ['field of a sign-in', { oauth: { client_secret: token } }],
      ['list of a sign-in', { oauth: { scopes: [token] } }],
    ])('stops for a password account when it belongs in an %s', async (_place, options) => {
      const stopped = { reason: 'missing_upstream_token', retryable: false };
      await expect(preProcessGraphTokens(options, password)).rejects.toMatchObject(stopped);
      expect(await findGraphTokens(options, password)).toBeUndefined();
    });

    it('does not take a failure of another kind for a missing token', async () => {
      const upstreamTokenProvider = () =>
        Promise.reject(Object.assign(new Error('stopped'), { name: 'AbortError' }));
      await expect(
        findGraphTokens({ url: token }, { ...graphOptions, upstreamTokenProvider }),
      ).rejects.toThrow('stopped');
    });

    it('leaves the configuration of a plugin alone', async () => {
      jest.mocked(mockGraphTokenResolver).mockClear();
      const options = { source: 'plugin', headers: { graph: token } };
      expect(await preProcessGraphTokens(options, graphOptions)).toBe(options);
      expect(mockGraphTokenResolver).not.toHaveBeenCalled();
    });
  });
});
