/**
 * @jest-environment jsdom
 */

/**
 * Tests for buildLoginRedirectUrl and apiBaseUrl under subdirectory deployments.
 *
 * Uses jest.isolateModules to re-import api-endpoints with a <base href="/chat/">
 * element present, simulating a subdirectory deployment where BASE_URL = '/chat'.
 *
 * Tests that need to override window.location use explicit function arguments
 * instead of mocking the global, since jsdom 26+ does not allow redefining it.
 */

function loadModuleWithBase(baseHref: string) {
  const base = document.createElement('base');
  base.setAttribute('href', baseHref);
  document.head.appendChild(base);

  const proc = process as typeof process & { browser?: boolean };
  const originalBrowser = proc.browser;

  let mod: typeof import('../src/api-endpoints');
  try {
    proc.browser = true;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- static import not usable inside isolateModules
      mod = require('../src/api-endpoints');
    });
    return mod!;
  } finally {
    proc.browser = originalBrowser;
    document.head.removeChild(base);
  }
}

describe('buildLoginRedirectUrl — subdirectory deployment (BASE_URL = /chat)', () => {
  let buildLoginRedirectUrl: typeof import('../src/api-endpoints').buildLoginRedirectUrl;
  let apiBaseUrl: typeof import('../src/api-endpoints').apiBaseUrl;

  beforeAll(() => {
    const mod = loadModuleWithBase('/chat/');
    buildLoginRedirectUrl = mod.buildLoginRedirectUrl;
    apiBaseUrl = mod.apiBaseUrl;
  });

  it('sets BASE_URL to "/chat" (trailing slash stripped)', () => {
    expect(apiBaseUrl()).toBe('/chat');
  });

  it('returns "/login" without base prefix (compatible with React Router navigate)', () => {
    const result = buildLoginRedirectUrl('/chat/c/new', '', '');
    expect(result).toMatch(/^\/login/);
    expect(result).not.toMatch(/^\/chat/);
  });

  it('strips base prefix from redirect_to when pathname includes base', () => {
    const result = buildLoginRedirectUrl('/chat/c/abc123', '?model=gpt-4', '');
    const redirectTo = decodeURIComponent(result.split('redirect_to=')[1]);
    expect(redirectTo).toBe('/c/abc123?model=gpt-4');
    expect(redirectTo).not.toContain('/chat/');
  });

  it('works with pathnames that do not include the base prefix', () => {
    const result = buildLoginRedirectUrl('/c/new', '', '');
    const redirectTo = decodeURIComponent(result.split('redirect_to=')[1]);
    expect(redirectTo).toBe('/c/new');
  });

  it('returns plain /login for base-prefixed login path', () => {
    expect(buildLoginRedirectUrl('/chat/login', '', '')).toBe('/login');
  });

  it('returns plain /login for base-prefixed login sub-path', () => {
    expect(buildLoginRedirectUrl('/chat/login/2fa', '', '')).toBe('/login');
  });

  it('returns plain /login when stripped path is root (no pointless redirect_to=/)', () => {
    const result = buildLoginRedirectUrl('/chat', '', '');
    expect(result).toBe('/login');
    expect(result).not.toContain('redirect_to');
  });

  it('composes correct full URL for window.location.href (apiBaseUrl + buildLoginRedirectUrl)', () => {
    const fullUrl = apiBaseUrl() + buildLoginRedirectUrl('/chat/c/abc123', '', '');
    expect(fullUrl).toBe('/chat/login?redirect_to=%2Fc%2Fabc123');
    expect(fullUrl).not.toContain('/chat/chat/');
  });

  it('encodes query params and hash correctly after stripping base', () => {
    const result = buildLoginRedirectUrl('/chat/c/deep', '?q=hello&submit=true', '#section');
    const redirectTo = decodeURIComponent(result.split('redirect_to=')[1]);
    expect(redirectTo).toBe('/c/deep?q=hello&submit=true#section');
  });

  it('does not strip base when path shares a prefix but is not a segment match', () => {
    const result = buildLoginRedirectUrl('/chatroom/c/abc123', '', '');
    const redirectTo = decodeURIComponent(result.split('redirect_to=')[1]);
    expect(redirectTo).toBe('/chatroom/c/abc123');
  });

  it('does not strip base from /chatbot path', () => {
    const result = buildLoginRedirectUrl('/chatbot', '', '');
    const redirectTo = decodeURIComponent(result.split('redirect_to=')[1]);
    expect(redirectTo).toBe('/chatbot');
  });
});

describe('resolveAppUrl', () => {
  describe('subdirectory deployment (BASE_URL = /chat)', () => {
    let resolveAppUrl: typeof import('../src/api-endpoints').resolveAppUrl;

    beforeAll(() => {
      resolveAppUrl = loadModuleWithBase('/chat/').resolveAppUrl;
    });

    it.each([
      ['/images/u1/a.png', '/chat/images/u1/a.png'],
      ['/api/files/download/u1/f1', '/chat/api/files/download/u1/f1'],
      ['/images/u1/avatar.png?manual=true', '/chat/images/u1/avatar.png?manual=true'],
      ['/c/new', '/chat/c/new'],
      ['/', '/chat/'],
      ['/chatroom/x', '/chat/chatroom/x'],
    ])('prefixes root-relative %s', (input, expected) => {
      expect(resolveAppUrl(input)).toBe(expected);
    });

    it.each([
      '/chat',
      '/chat/images/u1/a.png',
      '/chat?x=1',
      '/chat#top',
      'https://cdn.example.com/a.png',
      '//cdn.example.com/a.png',
      '/\\evil.example.com',
      'data:image/png;base64,AAAA',
      'blob:http://localhost/1234',
      'assets/logo.svg',
      '',
    ])('leaves %s unchanged', (input) => {
      expect(resolveAppUrl(input)).toBe(input);
    });

    it('is idempotent', () => {
      const once = resolveAppUrl('/images/u1/a.png');
      expect(resolveAppUrl(once)).toBe(once);
    });

    it('passes through null and undefined', () => {
      expect(resolveAppUrl(null)).toBeNull();
      expect(resolveAppUrl(undefined)).toBeUndefined();
    });

    it('keeps encoded ids under the subdirectory prefix without double-prefixing', () => {
      const mod = loadModuleWithBase('/chat/');
      const special = 'a/b?c#d%20e f';
      const encoded = encodeURIComponent(special);
      const urls = [
        mod.agents({ path: [special, 'expanded'] }),
        mod.getPromptGroup(special),
        mod.conversationTags(special),
        mod.shareMessages(special),
      ];
      expect(urls).toEqual([
        `/chat/api/agents/${encoded}/expanded`,
        `/chat/api/prompts/groups/${encoded}`,
        `/chat/api/tags/${encoded}`,
        `/chat/api/share/${encoded}`,
      ]);
      for (const url of urls) {
        expect(mod.resolveAppUrl(url)).toBe(url);
      }
    });
  });

  it('is a no-op at a root deployment', () => {
    const { resolveAppUrl } = loadModuleWithBase('/');
    expect(resolveAppUrl('/images/u1/a.png')).toBe('/images/u1/a.png');
    expect(resolveAppUrl('/c/new')).toBe('/c/new');
  });

  it('accepts an explicit base for document redirects and media URLs without double-prefixing', () => {
    const { resolveAppUrl } = loadModuleWithBase('/chat/');
    expect(resolveAppUrl('/c/new', '/sub/')).toBe('/sub/c/new');
    expect(resolveAppUrl('/sub/c/new?q=1', '/sub/')).toBe('/sub/c/new?q=1');
    expect(resolveAppUrl('/images/u1/a.png', 'https://example.com/sub/')).toBe(
      'https://example.com/sub/images/u1/a.png',
    );
    expect(resolveAppUrl('/sub/images/u1/a.png', 'https://example.com/sub/')).toBe(
      'https://example.com/sub/images/u1/a.png',
    );
    expect(resolveAppUrl('/images/u1/a.png', 'https://example.com/')).toBe(
      'https://example.com/images/u1/a.png',
    );
    expect(resolveAppUrl('/c/new', '/')).toBe('/c/new');
  });

  it.each([
    ['/images/u1/avatar.png', '/images', '/images/images/u1/avatar.png'],
    ['/images/agents/logo.png', '/images', '/images/images/agents/logo.png'],
    ['/c/new', '/c', '/c/c/new'],
    ['/api/files/download/u1/f1', '/api', '/api/api/files/download/u1/f1'],
    ['/api/agents', '/api', '/api/api/agents'],
    ['/assets/icon.svg', '/assets', '/assets/assets/icon.svg'],
    ['/images/u1/avatar.png', '/api/chat', '/api/chat/images/u1/avatar.png'],
    ['/images/u1/avatar.png', '/images/chat', '/images/chat/images/u1/avatar.png'],
  ])(
    'resolves %s once when mounted under colliding deployment prefix %s',
    (input, base, expected) => {
      const { resolveAppUrl } = loadModuleWithBase('/');
      expect(resolveAppUrl(input, base)).toBe(expected);
      expect(resolveAppUrl(expected, base)).toBe(expected);
    },
  );

  it('recognizes code output downloads when mounted under a colliding /api base', () => {
    const { codeOutputDownload } = loadModuleWithBase('/api/');
    const path = '/api/files/code/download/aaaaaaaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbbbbbbb';
    expect(codeOutputDownload(path, '/api')).toBe(`/api${path}`);
    expect(codeOutputDownload(`/api${path}`, '/api')).toBe(`/api${path}`);
  });
});

describe('buildLoginRedirectUrl — deep subdirectory (BASE_URL = /app/chat)', () => {
  let buildLoginRedirectUrl: typeof import('../src/api-endpoints').buildLoginRedirectUrl;
  let apiBaseUrl: typeof import('../src/api-endpoints').apiBaseUrl;

  beforeAll(() => {
    const mod = loadModuleWithBase('/app/chat/');
    buildLoginRedirectUrl = mod.buildLoginRedirectUrl;
    apiBaseUrl = mod.apiBaseUrl;
  });

  it('sets BASE_URL to "/app/chat"', () => {
    expect(apiBaseUrl()).toBe('/app/chat');
  });

  it('strips deep base prefix from redirect_to', () => {
    const result = buildLoginRedirectUrl('/app/chat/c/abc123', '', '');
    const redirectTo = decodeURIComponent(result.split('redirect_to=')[1]);
    expect(redirectTo).toBe('/c/abc123');
  });

  it('full URL does not double the base prefix', () => {
    const fullUrl = apiBaseUrl() + buildLoginRedirectUrl('/app/chat/c/abc123', '', '');
    expect(fullUrl).toBe('/app/chat/login?redirect_to=%2Fc%2Fabc123');
    expect(fullUrl).not.toContain('/app/chat/app/chat/');
  });

  it('does not strip from /app/chatroom (segment boundary check)', () => {
    const result = buildLoginRedirectUrl('/app/chatroom/page', '', '');
    const redirectTo = decodeURIComponent(result.split('redirect_to=')[1]);
    expect(redirectTo).toBe('/app/chatroom/page');
  });
});

describe('buildLoginRedirectUrl when deployment base collides with /login', () => {
  it('composes /login/login when mounted at /login/', () => {
    const { apiBaseUrl, buildLoginRedirectUrl } = loadModuleWithBase('/login/');
    expect(apiBaseUrl() + buildLoginRedirectUrl('/login/c/abc123', '', '')).toBe('/login/login');
    expect(`${apiBaseUrl()}/login/2fa/setup`).toBe('/login/login/2fa/setup');
  });
});

describe('isAppPagePath', () => {
  it.each([
    '/a/art-1',
    '/background-sign-in',
    '/c/new',
    '/c',
    '/c?x=1',
    '/channels/link',
    '/login/2fa',
    '/responses/r1/review',
    '/share/abc',
    '/forgot-password',
    '/code/setup/1',
    '/automations',
    '/events/connect/slack',
    '/settings/connections',
    '/workspace/projects',
  ])('recognizes %s as a client page', (path) => {
    const { isAppPagePath } = loadModuleWithBase('/');
    expect(isAppPagePath(path)).toBe(true);
  });

  it.each([
    '/cookbook/c/new',
    '/chat',
    '/codex',
    '/workspace-docs',
    '/settings',
    '/settings/profile',
    '/api/files/x',
    '/api/ping',
    '/images/a.png',
    'c/new',
    '',
    '//c/new',
  ])('does not claim %s', (path) => {
    const { isAppPagePath } = loadModuleWithBase('/');
    expect(isAppPagePath(path)).toBe(false);
  });
});
