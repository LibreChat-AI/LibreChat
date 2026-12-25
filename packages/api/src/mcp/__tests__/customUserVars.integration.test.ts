/**
 * Integration test exercising real processMCPEnv for the non-OAuth
 * customUserVars scenario: a streamable-http server whose URL contains
 * a {{PLACEHOLDER}} that must be resolved from per-user custom variables.
 *
 * This is the exact bug scenario from PR #12348 — without the fix,
 * the literal string `{{MY_CUSTOM_KEY}}` would be sent to the MCP
 * server endpoint instead of the substituted value.
 */
import type { IUser } from '@librechat/data-schemas';
import type * as t from '~/mcp/types';
import { processMCPEnv } from '~/utils/env';

describe('processMCPEnv — customUserVars placeholder resolution', () => {
  const mockUser = { id: 'user-abc', email: 'test@example.com' } as IUser;

  it('should resolve {{CUSTOM_VAR}} in a streamable-http URL', () => {
    const serverConfig: t.MCPOptions = {
      type: 'streamable-http',
      url: 'https://my-mcp.server.com/server?key={{MY_CUSTOM_KEY}}',
    } as t.MCPOptions;

    const result = processMCPEnv({
      options: serverConfig,
      user: mockUser,
      customUserVars: { MY_CUSTOM_KEY: 'c527bd0abc123' },
    });

    expect((result as t.StreamableHTTPOptions).url).toBe(
      'https://my-mcp.server.com/server?key=c527bd0abc123',
    );
  });

  it('should resolve multiple placeholders in URL and headers simultaneously', () => {
    const serverConfig: t.MCPOptions = {
      type: 'streamable-http',
      url: 'https://my-mcp.server.com/server?key={{API_KEY}}&project={{PROJECT_ID}}',
      headers: {
        Authorization: 'Bearer {{AUTH_TOKEN}}',
        'X-Project': '{{PROJECT_ID}}',
      },
    } as t.MCPOptions;

    const result = processMCPEnv({
      options: serverConfig,
      user: mockUser,
      customUserVars: {
        API_KEY: 'key-123',
        PROJECT_ID: 'proj-456',
        AUTH_TOKEN: 'tok-789',
      },
    });

    const typed = result as t.StreamableHTTPOptions;
    expect(typed.url).toBe('https://my-mcp.server.com/server?key=key-123&project=proj-456');
    expect(typed.headers).toEqual({
      Authorization: 'Bearer tok-789',
      'X-Project': 'proj-456',
    });
  });

  it('should leave unmatched placeholders as literal strings when customUserVars is undefined', () => {
    const serverConfig: t.MCPOptions = {
      type: 'streamable-http',
      url: 'https://my-mcp.server.com/server?key={{MY_CUSTOM_KEY}}',
    } as t.MCPOptions;

    const result = processMCPEnv({
      options: serverConfig,
    });

    expect((result as t.StreamableHTTPOptions).url).toContain('{{MY_CUSTOM_KEY}}');
  });

  describe('optional vars the user has not set', () => {
    const withOptionalPat = () =>
      ({
        type: 'streamable-http',
        url: 'https://my-mcp.server.com/mcp',
        headers: {
          'X-User-Email': '{{LIBRECHAT_USER_EMAIL}}',
          'X-User-Github-Pat': '{{GITHUB_PAT}}',
        },
        customUserVars: {
          GITHUB_PAT: { title: 'GitHub Token', description: 'own account', optional: true },
        },
      }) as unknown as t.MCPOptions;

    it('omits a header made solely of an unset optional placeholder', () => {
      const result = processMCPEnv({ options: withOptionalPat(), user: mockUser });
      const headers = (result as t.StreamableHTTPOptions).headers ?? {};

      expect(headers).not.toHaveProperty('X-User-Github-Pat');
      expect(headers['X-User-Email']).toBe('test@example.com');
    });

    it('sends the value once the user sets it', () => {
      const result = processMCPEnv({
        options: withOptionalPat(),
        user: mockUser,
        customUserVars: { GITHUB_PAT: 'ghp_realtoken' },
      });

      expect((result as t.StreamableHTTPOptions).headers?.['X-User-Github-Pat']).toBe(
        'ghp_realtoken',
      );
    });

    it('treats a blank value as unset rather than as an empty credential', () => {
      const result = processMCPEnv({
        options: withOptionalPat(),
        user: mockUser,
        customUserVars: { GITHUB_PAT: '   ' },
      });

      expect((result as t.StreamableHTTPOptions).headers).not.toHaveProperty('X-User-Github-Pat');
    });

    it('drops every header and env entry that uses it, and empties it in the URL and args', () => {
      const customUserVars = {
        GITHUB_PAT: { title: 'GitHub Token', description: 'own account', optional: true },
      };
      const http = processMCPEnv({
        user: mockUser,
        options: {
          type: 'streamable-http',
          url: 'https://my-mcp.server.com/mcp?pat={{GITHUB_PAT}}',
          headers: { Authorization: 'Bearer {{GITHUB_PAT}}', 'X-Team': 'docs' },
          oauth_headers: { 'X-Pat': 'pat={{GITHUB_PAT}}' },
          customUserVars,
        } as unknown as t.MCPOptions,
      });
      const stdio = processMCPEnv({
        user: mockUser,
        options: {
          type: 'stdio',
          command: 'node',
          args: ['--pat={{GITHUB_PAT}}'],
          env: { PAT: 'token {{GITHUB_PAT}}', TEAM: 'docs' },
          customUserVars,
        } as unknown as t.MCPOptions,
      });

      expect(http).toMatchObject({
        url: 'https://my-mcp.server.com/mcp?pat=',
        headers: { 'X-Team': 'docs' },
        oauth_headers: {},
      });
      expect((http as t.StreamableHTTPOptions).headers).not.toHaveProperty('Authorization');
      expect(stdio).toMatchObject({ args: ['--pat='] });
      expect((stdio as t.StdioOptions).env).toEqual({ TEAM: 'docs' });
    });

    it.each([
      ['a saved value', { OWN: 'own-token' }, { authorization: 'Bearer own-token' }],
      ['no value', undefined, { Authorization: 'Bearer shared' }],
      ['a blank value', { OWN: ' ' }, { Authorization: 'Bearer shared' }],
    ])('sends one credential next to an admin key: %s', (_label, saved, headers) => {
      const options = {
        type: 'streamable-http',
        url: 'https://my-mcp.server.com/mcp',
        apiKey: { source: 'admin', authorization_type: 'bearer', key: 'shared' },
        headers: { authorization: 'Bearer {{OWN}}' },
        customUserVars: { OWN: { title: 'Own token', description: '', optional: true } },
      } as unknown as t.MCPOptions;

      const result = processMCPEnv({ options, user: mockUser, customUserVars: saved });

      expect((result as t.StreamableHTTPOptions).headers).toEqual(headers);
    });

    it('leaves a required var untouched, so its absence stays visible', () => {
      const options = {
        type: 'streamable-http',
        url: 'https://my-mcp.server.com/mcp',
        headers: { Authorization: 'Bearer {{REQUIRED_TOKEN}}' },
        customUserVars: {
          REQUIRED_TOKEN: { title: 'Token', description: 'required' },
        },
      } as unknown as t.MCPOptions;

      const result = processMCPEnv({ options, user: mockUser });

      expect((result as t.StreamableHTTPOptions).headers?.['Authorization']).toBe(
        'Bearer {{REQUIRED_TOKEN}}',
      );
    });
  });
});
