import { getOAuthCallbackUrl, resolveOAuthCallbackUrl, resolveOAuthRequestUrl } from './url';

describe('getOAuthCallbackUrl', () => {
  it.each([
    ['https://server.example', 'https://server.example'],
    ['https://server.example/', 'https://server.example'],
    ['https://server.example///', 'https://server.example'],
    ['https://server.example/chat', 'https://server.example/chat'],
    ['https://server.example/chat/', 'https://server.example/chat'],
    ['https://server.example/chat///', 'https://server.example/chat'],
    ['https://server.example/apps/librechat/', 'https://server.example/apps/librechat'],
  ])('joins %s to callback paths without duplicate slashes', (baseUrl, expected) => {
    for (const callbackPath of [
      '/api/mcp/test-server/oauth/callback',
      '/api/mcp/oauth/callback',
      '/api/actions/test-action/oauth/callback',
    ]) {
      expect(getOAuthCallbackUrl(baseUrl, callbackPath)).toBe(`${expected}${callbackPath}`);
    }
  });
});

describe('resolveOAuthCallbackUrl', () => {
  it.each([
    [
      'joins a leading-slash path onto a server with a trailing slash',
      'https://chat.example.com/team/',
      '/oauth/saml/callback',
      '/oauth/saml/callback',
      'https://chat.example.com/team/oauth/saml/callback',
    ],
    [
      'normalizes a relative path missing a leading slash',
      'https://chat.example.com/',
      'oauth/google/callback',
      '/oauth/google/callback',
      'https://chat.example.com/oauth/google/callback',
    ],
    [
      'falls back to the default path when the callback is unset',
      'https://chat.example.com/',
      undefined,
      '/oauth/github/callback',
      'https://chat.example.com/oauth/github/callback',
    ],
    [
      'falls back to the default path when the callback is blank',
      'https://chat.example.com/',
      '   ',
      '/oauth/discord/callback',
      'https://chat.example.com/oauth/discord/callback',
    ],
    [
      'preserves a complete https URL verbatim',
      'https://chat.example.com/team/',
      'https://SSO.example.com/Return?q=%2F',
      '/oauth/saml/callback',
      'https://SSO.example.com/Return?q=%2F',
    ],
    [
      'trims whitespace around a complete http URL',
      'https://chat.example.com',
      '  http://localhost:3080/custom/cb  ',
      '/oauth/apple/callback',
      'http://localhost:3080/custom/cb',
    ],
    [
      'returns the path alone when the server domain is unset or blank',
      '   ',
      undefined,
      '/oauth/facebook/callback',
      '/oauth/facebook/callback',
    ],
    [
      'preserves a complete URL even when the server domain is unset',
      undefined,
      'https://sso.example.com/cb',
      '/oauth/openid/callback',
      'https://sso.example.com/cb',
    ],
  ])('%s', (_label, server, callback, defaultPath, expected) => {
    expect(resolveOAuthCallbackUrl(server, callback, defaultPath)).toBe(expected);
  });
});

describe('resolveOAuthRequestUrl', () => {
  it.each([
    [
      'keeps origin and path from the configured callback URL and query from the request',
      'https://sso.example.org/auth/callback',
      '/oauth/openid/callback?code=abc&state=1%2F2#ignored',
      undefined,
      'https://sso.example.org/auth/callback?code=abc&state=1%2F2',
    ],
    [
      'leaves search empty for authorization start requests',
      'https://chat.example.com/team/oauth/openid/callback',
      '/oauth/openid',
      undefined,
      'https://chat.example.com/team/oauth/openid/callback',
    ],
    [
      'falls back to the request origin when callback URL is relative',
      '/oauth/openid/callback',
      '/oauth/openid/callback?code=abc',
      { protocol: 'https', host: 'chat.example.com:8443' },
      'https://chat.example.com:8443/oauth/openid/callback?code=abc',
    ],
  ])('%s', (_label, callbackUrl, requestUrl, request, expected) => {
    expect(resolveOAuthRequestUrl(callbackUrl, requestUrl, request).href).toBe(expected);
  });
});
