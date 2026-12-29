import {
  sanitizeTelemetryUrl,
  sanitizeSpanAttributes,
  sanitizeReplayEvent,
  isReplayRouteAllowed,
  isCredentialRequest,
} from './privacy';

const secret = 'synthetic-login-token-do-not-export';
const url = `https://alice:${secret}@librechat.example/c/new?tempToken=${secret}#${secret}`;

it.each([
  '/login',
  '/login/2fa',
  '/login/2fa/setup',
  '/register',
  '/forgot-password',
  '/reset-password',
  '/verify',
  '/oauth/success',
  '/',
  '/app/login/2fa',
  '/LOGIN/2fa',
  '/%6cogin/2fa',
])('excludes the authentication route %s', (pathname) => {
  expect(isReplayRouteAllowed(pathname)).toBe(false);
});

it('keeps chat and other ordinary application routes recordable', () => {
  expect(isReplayRouteAllowed('/c/new')).toBe(true);
  expect(isReplayRouteAllowed('/search')).toBe(true);
});

it('strips credentials, query strings and fragments without changing useful URL paths', () => {
  expect(sanitizeTelemetryUrl(url)).toBe('https://librechat.example/c/new');
  expect(sanitizeTelemetryUrl(`/c/new?tempToken=${secret}#${secret}`)).toBe('/c/new');
  expect(sanitizeTelemetryUrl(`assets/image.png?token=${secret}`)).toBe('assets/image.png');
  expect(sanitizeTelemetryUrl(`//cdn.example/image.png?token=${secret}`)).toBe(
    '//cdn.example/image.png',
  );
  expect(sanitizeTelemetryUrl(`javascript:${secret}`)).toBe('[redacted]');
  expect(sanitizeTelemetryUrl(`data:text/html,${secret}`)).toBe('[redacted]');
});

it('sanitizes recorder metadata before it can enter the SDK queue', () => {
  const event = sanitizeReplayEvent(
    { type: 4, timestamp: 1, data: { href: url, width: 1200, height: 800 } },
    '/c/new',
  );
  expect(event).toMatchObject({ type: 4, data: { href: 'https://librechat.example/c/new' } });
  expect(JSON.stringify(event)).not.toContain(secret);
});

it('drops auth-screen metadata and snapshots even during a route/effect race', () => {
  const authUrl = `https://librechat.example/login/2fa?tempToken=${secret}`;
  expect(
    sanitizeReplayEvent(
      { type: 4, timestamp: 1, data: { href: authUrl, width: 1, height: 1 } },
      '/c/new',
    ),
  ).toEqual({ type: 0, timestamp: 1, data: {} });
  const event = sanitizeReplayEvent(
    {
      type: 2,
      timestamp: 2,
      data: {
        initialOffset: { top: 0, left: 0 },
        node: { type: 0, id: 1, childNodes: [{ type: 3, id: 2, textContent: secret }] },
      },
    },
    '/login/2fa',
  );
  expect(event).toEqual({ type: 0, timestamp: 2, data: {} });
});

it('sanitizes URL attributes and CSS in the complete DOM snapshot', () => {
  const event = sanitizeReplayEvent(
    {
      type: 2,
      timestamp: 1,
      data: {
        initialOffset: { top: 0, left: 0 },
        node: {
          type: 0,
          id: 1,
          childNodes: [
            {
              type: 2,
              id: 2,
              tagName: 'a',
              attributes: {
                href: url,
                'data-url': `/relative?tempToken=${secret}`,
                'data-src': url,
                srcset: `${url} 1x, /image.png?token=${secret} 2x`,
                style: `background:url('/image.png?token=${secret}')`,
                srcdoc: secret,
              },
              childNodes: [{ type: 3, id: 3, textContent: `a { background: url('${url}') }` }],
            },
          ],
        },
      },
    },
    '/c/new',
  );
  expect(JSON.stringify(event)).not.toContain(secret);
  expect(JSON.stringify(event)).toContain('https://librechat.example/c/new');
});

it('sanitizes newly inserted nodes and attribute mutations', () => {
  const event = sanitizeReplayEvent(
    {
      type: 3,
      timestamp: 1,
      data: {
        source: 0,
        adds: [
          {
            parentId: 1,
            nextId: null,
            node: { type: 2, id: 2, tagName: 'img', attributes: { src: url }, childNodes: [] },
          },
        ],
        removes: [],
        texts: [],
        attributes: [
          { id: 3, attributes: { href: url, src: null } },
          { id: 4, attributes: { rr_src: `/frame?token=${secret}` } },
        ],
      },
    },
    '/c/new',
  );
  expect(JSON.stringify(event)).not.toContain(secret);
  expect(event).toMatchObject({
    data: { attributes: [{ id: 3 }, { attributes: { rr_src: '/frame' } }] },
  });
});

it('sanitizes the CSS of constructed stylesheets', () => {
  const rule = `a { background: url('${url}') }`;
  const styles = [{ styleId: 1, rules: [{ rule, index: 0 }] }];
  const changes: Extract<Parameters<typeof sanitizeReplayEvent>[0], { type: 3 }>['data'][] = [
    { source: 8, styleId: 1, replace: rule },
    { source: 8, styleId: 1, replaceSync: rule },
    { source: 15, id: 1, styleIds: [1], styles },
  ];
  for (const data of changes) {
    const event = JSON.stringify(sanitizeReplayEvent({ type: 3, timestamp: 1, data }, '/c/new'));
    expect(event).not.toContain(secret);
    expect(event).toContain('https://librechat.example/c/new');
  }
});

it("removes the id of an artifact's public link from addresses", () => {
  const linkId = 'Abc_def-0123456789abcdefGHIJKLMN';
  expect(
    sanitizeSpanAttributes({
      'http.url': `https://chat.example.com/api/share/artifact/${linkId}`,
      'location.href': `https://chat.example.com/share/artifact/${linkId}?x=1`,
      note: `opened https://chat.example.com/share/artifact/${linkId}`,
    }),
  ).toEqual({
    'http.url': 'https://chat.example.com/api/share/artifact/redacted',
    'location.href': 'https://chat.example.com/share/artifact/redacted',
    note: 'opened https://chat.example.com/share/artifact/redacted',
  });
  expect(sanitizeTelemetryUrl(`/share/artifact/${linkId}`)).toBe('/share/artifact/redacted');
  /** What an open page sends to ask whether it may go on holds the signed addresses. */
  expect(isCredentialRequest({ 'http.url': `/api/share/artifact/${linkId}/check` })).toBe(true);
});

it('removes the signed token from the address of an artifact', () => {
  const token = `WyJhIiwxXQ.${'s-'.repeat(21)}s`;
  const address = `https://artifacts.example.com/exhibit/${token}/view`;
  const redacted = 'https://artifacts.example.com/exhibit/redacted/view';
  const attributes = { src: address, rr_src: address, 'data-src': `/exhibit/${token}/view` };
  const node = { type: 2 as const, id: 2, tagName: 'iframe' as const, attributes, childNodes: [] };
  const event = sanitizeReplayEvent(
    {
      type: 3,
      timestamp: 1,
      data: {
        source: 0,
        adds: [{ parentId: 1, nextId: null, node }],
        removes: [],
        texts: [],
        attributes: [],
      },
    },
    '/c/new',
  );
  expect(attributes).toEqual({
    src: redacted,
    rr_src: redacted,
    'data-src': '/exhibit/redacted/view',
  });
  expect(JSON.stringify(event)).not.toContain(token);
  expect(sanitizeSpanAttributes({ 'http.url': address, note: `at ${address}` })).toEqual({
    'http.url': redacted,
    note: `at ${redacted}`,
  });
  expect(sanitizeSpanAttributes({ 'http.url': 'https://example.com/exhibit/hall-2/view' })).toEqual(
    { 'http.url': 'https://example.com/exhibit/hall-2/view' },
  );
});

it('sanitizes structured style mutations, CSSOM rules and declaration updates', () => {
  const mutation = sanitizeReplayEvent(
    {
      type: 3,
      timestamp: 1,
      data: {
        source: 0,
        adds: [],
        removes: [],
        texts: [{ id: 1, value: null }],
        attributes: [
          {
            id: 2,
            attributes: {
              style: {
                background: `url('${url}')`,
                'background-image': [`url('${url}')`, 'important'],
                color: false,
              },
            },
          },
        ],
      },
    },
    '/c/new',
  );
  const rule = sanitizeReplayEvent(
    {
      type: 3,
      timestamp: 1,
      data: { source: 8, id: 1, adds: [{ rule: `a { background: url('${url}') }` }] },
    },
    '/c/new',
  );
  const declaration = sanitizeReplayEvent(
    {
      type: 3,
      timestamp: 1,
      data: {
        source: 13,
        id: 1,
        index: [0],
        set: { property: 'background', value: `url('${url}')`, priority: 'important' },
      },
    },
    '/c/new',
  );
  expect(JSON.stringify([mutation, rule, declaration])).not.toContain(secret);
});

it('sanitizes SDK document/referrer/network span attributes and standalone query values', () => {
  const attributes = sanitizeSpanAttributes({
    'location.href': url,
    'document.referrer': url,
    'http.url': url,
    'http.target': `/api/check?token=${secret}`,
    'url.query': `token=${secret}`,
    'url.fragment': secret,
    urls: [url],
    message: `failed resource ${url}`,
    count: 3,
  });
  expect(JSON.stringify(attributes)).not.toContain(secret);
  expect(attributes).toMatchObject({
    'location.href': 'https://librechat.example/c/new',
    'http.target': '/api/check',
    'url.query': '',
    'url.fragment': '',
    count: 3,
  });
});

it.each(['', '/librechat'])(
  "keeps a provider's authorization code and install state out of every address at %s/events/connect",
  (base) => {
    const callback = `https://librechat.example${base}/events/connect/github?code=${secret}&installation_id=4400&setup_action=install&state=${secret}.${secret}.${secret}`;
    const attributes = sanitizeSpanAttributes({
      'location.href': callback,
      'document.referrer': callback,
      'http.url': callback,
      'http.target': `${base}/events/connect/github?code=${secret}&state=${secret}`,
      'url.query': `code=${secret}&state=${secret}`,
      message: `navigated to ${callback}`,
    });
    expect(JSON.stringify(attributes)).not.toContain(secret);
    expect(attributes).toMatchObject({
      'location.href': `https://librechat.example${base}/events/connect/github`,
      'http.target': `${base}/events/connect/github`,
      'url.query': '',
    });
    expect(
      sanitizeReplayEvent(
        { type: 4, timestamp: 1, data: { href: callback, width: 1, height: 1 } },
        `${base}/events/connect/github`,
      ),
    ).toMatchObject({ data: { href: `https://librechat.example${base}/events/connect/github` } });
  },
);

it.each(['request', 'response'])(
  'drops %s credential headers in string and array form',
  (direction) => {
    const headers = [
      'authorization',
      'Authorization',
      'proxy-authorization',
      'proxy_authorization',
      'cookie',
      'set-cookie',
      'Set_Cookie',
      'api-key',
      'api_key',
      'apikey',
      'X-API-Key',
      'X_HDX_API_KEY',
      'token',
      'x-access-token',
      'x-librechat-fixed-approval-token',
      'x_librechat_fixed_approval_token',
      'x-librechat-fixed-stream-token',
      'x_librechat_fixed_stream_token',
      'X_Refresh_Token',
      'x-amz-security-token',
      'signature',
      'X-Signature',
      'signature-input',
    ];
    for (const header of headers) {
      for (const value of [secret, [secret]]) {
        const key = `http.${direction}.header.${header}`;
        const source = { [key]: value, 'http.status_code': 200 };
        expect(sanitizeSpanAttributes(source)).toEqual({ 'http.status_code': 200 });
        expect(source[key]).toEqual(value);
      }
    }
  },
);

it('removes product correlation headers before export', () => {
  const id = 'd79706cc-4ddf-4cf7-b99a-333755af9be8';
  expect(
    sanitizeSpanAttributes({
      'http.request.header.x_librechat_product_session_id': id,
      'http.request.header.x-librechat-product-submission-id': [id],
      'HTTP.RESPONSE.HEADER.X_LIBRECHAT_PRODUCT_SESSION_ID': id,
      'http.request.header.x_request_id': ['request-123'],
    }),
  ).toEqual({ 'http.request.header.x_request_id': ['request-123'] });
});

it('checks header names before URL redaction and preserves ordinary attributes', () => {
  expect(
    sanitizeSpanAttributes({
      'HTTP.REQUEST.HEADER.Authorization': secret,
      'http.response.header.x_token_url': secret,
      'http.request.header.content_type': ['application/json'],
      'http.response.header.x_request_id': ['request-123'],
      'http.response.header.location': [url],
      'http.method': 'POST',
      'gen_ai.usage.input_tokens': 10,
      count: 3,
    }),
  ).toEqual({
    'http.request.header.content_type': ['application/json'],
    'http.response.header.x_request_id': ['request-123'],
    'http.response.header.location': ['https://librechat.example/c/new'],
    'http.method': 'POST',
    'gen_ai.usage.input_tokens': 10,
    count: 3,
  });
});

it.each([
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/refresh',
  '/api/auth/resetPassword',
  '/api/auth/2fa/setup/confirm',
  '/api/auth/passkey/login/verify',
  '/api/auth/graph-token',
  '/app/api/auth/graph-token',
  '/api/auth/sharepoint-download',
  '/app/api/auth/sharepoint-download',
  '/oauth/openid/callback',
  '/oauth/saml/callback',
  '/api/user',
  '/api/user/',
  '/api/user//',
  '/API/USER//',
  '/app/api/user',
  '/app/api/user//',
  '/API/User',
  '/api/user/verify',
  '/api/user/verify/resend',
  '/api/user/email/change',
  '/api/user/email/verify',
  '/api/user/delete',
  '/api/user/plugins',
  '/api/keys',
  '/librechat/api/keys',
  '/api/api-keys',
  '/api/mcp/oauth/tokens/flow-123',
  '/api/mcp/server-123/oauth/bind',
  '/api/mcp/server-123/oauth/callback',
  '/api/mcp/server-123/auth-values',
  '/librechat/api/mcp/server-123/auth-values/',
  '/api/mcp/servers',
  '/api/mcp/servers/server-123',
  '/api/agents/actions/agent-123',
  '/api/agents/agent-123/secrets',
  '/api/agents/agent-123/secrets/SHOP_TOKEN',
  '/librechat/api/agents/agent-123/secrets/SHOP_TOKEN/',
  '/api/agents/secrets/mine/agent-123',
  '/librechat/api/agents/secrets/mine/agent-123/SHOP_TOKEN',
  '/api/actions/action-123/oauth/callback',
  '/api/pull-requests/oauth/connect',
  '/api/integrations/github/connect',
  '/api/integrations/oauth/callback',
  '/api/admin/login/local',
  '/api/admin/oauth/exchange',
  '/api/admin/oauth/refresh',
  '/api/admin/config/user/user-123/fields',
  '/api/admin/config/tenant/tenant-123/changes',
  '/api/admin/langfuse/connection',
  '/api/admin/langfuse/connection/test',
  '/api/admin/skills/sync/credentials/github',
  '/api/agents/session-handoff/proposals',
  '/app/api/agents/session-handoff/confirmations',
  '/api/agents/session-handoff/receipts/receipt-id',
  '/api/admin/events/connections',
  '/api/admin/events/connections/install',
  '/api/schedules/runs/run-123/pause',
  '/api/schedules/runs/run-123/stream',
  '/librechat/api/schedules/runs/run-123/stream/',
  '/api/schedules/runs/run-123/stop',
  '/librechat/api/schedules/runs/run-123/stop/',
  '/librechat/api/schedules/runs/run-123/pause/',
  '/api/agents/chat/fixed/dispatch',
  '/librechat/api/agents/chat/fixed/dispatch/',
  '/api/agents/chat/fixed/stream/chat-123',
  '/librechat/api/agents/chat/fixed/stream/chat-123/',
  '/api/messages/convo-1/owner-text',
  '/api/messages/convo-1/owner-text/',
  '/api/messages/convo-1/owner-text//',
  '/librechat/api/messages/convo-1/owner-text',
  '/app/api/messages/convo-1/owner-text/',
  '/api/messages/convo%2F1/owner-text',
  '/api/messages/convo%201/owner-text',
  '/api/messages/convo%ZZ/owner-text',
  '/API/Messages/Convo-1/Owner-Text/',
  '/api/agents/events/setup/connections',
  '/api/agents/events/setup/connections/install',
  '/librechat/api/agents/events/setup/connections',
  '/librechat/api/agents/events/setup/connections/install/',
  '/api/agents/events/setup/sources',
  '/api/agents/events/setup/sources/conn_123/rotate',
  '/librechat/api/agents/events/setup/sources/',
  '/librechat/api/agents/events/setup/sources/conn_123/rotate/',
  '/api/agents/events/setup/tokens',
  '/librechat/api/agents/events/setup/tokens/',
  '/api/admin/code-environments/worker-123/pairings',
  '/api/code-environments/pairings',
  '/api/code-environments/setup/complete',
  '/api/channels/discord/apps',
  '/api/channels/discord/control/123/interaction',
  '/base/api/channels/discord/control/456/interaction/',
  '/api/channels/discord/connect',
  '/api/channels/discord/oauth/callback',
  '/base/api/channels/discord/oauth/callback/',
  '/api/channels/workspaces/apps',
  '/api/channels/workspaces/connect',
  '/api/channels/workspaces/oauth/callback',
  '/api/channels/links/preview',
  '/api/channels/links/accept',
  '/base/api/channels/links/accept/',
  '/librechat/api/channels/links/preview',
  '/api/agents/agent-123/channels/channel-123',
  '/api/artifacts/artifact-123/versions/2/view',
  '/api/artifacts/artifact-123/versions/2/report',
  '/chat/api/artifacts/artifact-123/versions/2/report/',
  '/api/artifacts/artifact-123/versions/2/calls',
  '/api/artifacts/artifact-123/versions/2/records',
  '/chat/api/artifacts/artifact-123/versions/2/records/',
  '/chat/api/artifacts/artifact-123/versions/2/consent/',
  '/api/artifacts/embeds',
  '/chat/api/artifacts/embeds/',
  '/chat/api/share/share_1/artifacts/embeds',
  '/chat/api/share/share_1/artifacts/artifact-123/versions/2/check/',
  '/app/api/auth/refresh',
  '/app/oauth/openid/callback',
  '/proxy/api/app/oauth/openid/callback',
  '/oauth/google',
  '/oauth/facebook/callback',
  '/oauth/github/callback',
  '/oauth/discord/callback',
  '/oauth/apple/callback',
  '/app/%61pi/auth/refresh',
  '/app/api%2fauth%2frefresh',
  '/API/Auth/Refresh/',
  '/api/auth/%ZZ',
])('removes credential request and response bodies for %s', (pathname) => {
  const requestUrl = `https://librechat.example${pathname}?retry=true#fragment`;
  for (const body of [secret, [secret]]) {
    const source = Object.freeze({
      'http.url': requestUrl,
      'http.method': 'POST',
      'http.status_code': 200,
      'http.request.body': body,
      'http.response.body': body,
      'http.request.header.content_type': ['application/json'],
    });
    expect(isCredentialRequest(source)).toBe(true);
    expect(sanitizeSpanAttributes(source)).toEqual({
      'http.url': `https://librechat.example${pathname}`,
      'http.method': 'POST',
      'http.status_code': 200,
      'http.request.header.content_type': ['application/json'],
    });
    expect(source['http.request.body']).toEqual(body);
    expect(source['http.response.body']).toEqual(body);
  }
});

it.each([
  '/api/agents/chat',
  '/api/agents/chat/stream/chat-123',
  '/api/messages',
  '/api/user/preferences',
  '/api/user/settings/favorites',
  '/api/mcp/tools',
  '/api/mcp/resources/read',
  '/api/mcp/server-123/reinitialize',
  '/api/admin/users',
  '/api/admin/roles',
  '/api/admin/langfuse/prompts',
  '/api/admin/skills/sync/run',
  '/api/admin/events/connections/conn_123',
  '/api/admin/events/dead',
  '/api/agents/events/setup/access',
  '/api/agents/events/setup/dead',
  '/api/agents/events/setup/dead/507f1f77bcf86cd799439011/requeue',
  '/api/agents/events/setup/connections/conn_123',
  '/api/agents/events/setup/connections/conn_123/usage',
  '/api/agents/events/setup/sources/conn_123/retire',
  '/api/agents/events/setup/tokens/conn_123',
  '/api/agents/events/connections',
  '/api/code-environments',
  '/api/code-environments/worker-123/status',
  '/api/code-environments/setup/attempt-123/approve',
  '/api/agents/agent-123/channels/channel-123/workspace-routes',
  '/api/artifacts/artifact-123/versions/2',
  '/api/channels/workspaces/workspace-123/managers',
  '/api/channels/links',
  '/api/channels/links/summary',
  '/base/api/channels/links/discord',
  '/api/authors',
  '/api/keys-export',
  '/api/user/pluginsettings',
  '/api/users',
  '/api/user//preferences',
  '/api/user//settings/favorites',
  '/api/user/settings//',
  '/api/mcp/servers-list',
  '/api/agents/actions-report',
  '/api/pull-requests/oauth-status',
  '/api/integrations',
  '/oauth-status',
  '/app/api/authors?next=/api/auth/refresh',
  '/app/api/messages#/api/auth/refresh',
])('preserves opted-in ordinary request bodies for %s', (pathname) => {
  const source = {
    'http.url': `https://librechat.example${pathname}`,
    'location.href': 'https://librechat.example/login',
    'http.request.body': 'ordinary prompt',
    'http.response.body': ['ordinary response'],
    'http.status_code': 200,
  };
  expect(isCredentialRequest(source)).toBe(false);
  expect(sanitizeSpanAttributes(source)).toMatchObject({
    'http.request.body': 'ordinary prompt',
    'http.response.body': ['ordinary response'],
    'http.status_code': 200,
  });
});

it('propagates credential body removal to attribute bags without a request URL', () => {
  const source = Object.freeze({
    'HTTP.REQUEST.BODY': secret,
    'http.response.body': [secret],
    'http.response.body.size': 123,
    'http.status_code': 200,
  });
  expect(sanitizeSpanAttributes(source, true)).toEqual({
    'http.response.body.size': 123,
    'http.status_code': 200,
  });
  expect(source['HTTP.REQUEST.BODY']).toBe(secret);
  expect(source['http.response.body']).toEqual([secret]);
  expect(sanitizeSpanAttributes(source)).toEqual(source);
});

it('uses relative request URLs and ignores page, referrer, missing and invalid URL attributes', () => {
  expect(isCredentialRequest({ 'http.url': '/app/api/auth/refresh?retry=true' })).toBe(true);
  expect(isCredentialRequest({ 'http.url': 'api/auth/refresh' })).toBe(true);
  expect(isCredentialRequest({ 'http.url': 'http://[invalid' })).toBe(false);
  expect(isCredentialRequest({ 'http.url': ['/api/auth/refresh'] })).toBe(false);
  expect(
    isCredentialRequest({
      'location.href': '/api/auth/refresh',
      'document.referrer': '/api/auth/refresh',
    }),
  ).toBe(false);
  expect(isCredentialRequest({})).toBe(false);
});

it.each(['/api/user', '/api/user/', '/api/user//', '/app/api/user'])(
  'removes the current user profile from the response of %s',
  (pathname) => {
    const profile = JSON.stringify({
      email: 'user@example.com',
      name: 'Synthetic User',
      username: 'synthetic-user',
    });
    const source = Object.freeze({
      'http.url': `https://librechat.example${pathname}?fields=all#top`,
      'http.method': 'GET',
      'http.status_code': 200,
      'http.response.body': profile,
    });
    expect(isCredentialRequest(source)).toBe(true);
    expect(sanitizeSpanAttributes(source)).toEqual({
      'http.url': `https://librechat.example${pathname}`,
      'http.method': 'GET',
      'http.status_code': 200,
    });
    expect(source['http.response.body']).toBe(profile);
  },
);

it.each(['GET', 'PUT', 'DELETE'])(
  'removes the id of a public link from what managing it sends and answers (%s)',
  (method) => {
    const linkId = 'Abc_def-0123456789abcdefGHIJKLMN';
    for (const base of ['', '/base'])
      for (const route of ['link', 'link/']) {
        const source = {
          'http.url': `https://librechat.example${base}/api/artifacts/one/${route}`,
          'http.method': method,
          'http.request.body': JSON.stringify({ seen: { linkId, revision: 1 }, version: 2 }),
          'http.response.body': JSON.stringify({
            error: { code: 'link_conflict', link: { linkId } },
          }),
        };
        expect(isCredentialRequest(source)).toBe(true);
        expect(JSON.stringify(sanitizeSpanAttributes(source))).not.toContain(linkId);
      }
  },
);

it('removes the signed address a visitor of a public link is answered with', () => {
  const url = `https://artifacts.example/exhibit/${secret}/view`;
  for (const base of ['', '/base']) {
    const source = {
      'http.url': `https://librechat.example${base}/api/share/artifact/Abc_def-0123456789abcdefGHIJKLMN`,
      'http.method': 'GET',
      'http.response.body': JSON.stringify({ title: 'Plan', kind: 'html', url, expiresAt: null }),
    };
    const exchange = {
      'http.url': `${source['http.url']}/embeds`,
      'http.method': 'POST',
      'http.request.body': JSON.stringify({ ticket: secret }),
      'http.response.body': JSON.stringify({ isShown: true, title: 'Plan', url }),
    };
    for (const one of [source, exchange]) {
      const sanitized = JSON.stringify(sanitizeSpanAttributes(one));
      expect(sanitized).not.toContain(secret);
      expect(sanitized).not.toContain('Abc_def-0123456789abcdefGHIJKLMN');
    }
  }
});

it('removes the signed address of an artifact that a shared chat opens', () => {
  const url = 'https://artifacts.example/exhibit/content.signature/view';
  for (const base of ['', '/base']) {
    const sanitized = JSON.stringify(
      sanitizeSpanAttributes({
        'http.url': `https://librechat.example${base}/api/share/share_1/artifacts/one/versions/2`,
        'http.method': 'GET',
        'http.response.body': JSON.stringify({ title: 'Plan', kind: 'html', url }),
      }),
    );
    expect(sanitized).not.toContain('content.signature');
    expect(sanitized).not.toContain('Plan');
  }
  const chat = {
    'http.url': 'https://librechat.example/api/share/share_1',
    'http.method': 'GET',
    'http.response.body': 'chat-marker',
  };
  expect(JSON.stringify(sanitizeSpanAttributes(chat))).toContain('chat-marker');
});

it('keeps the bodies of an artifact itself recordable', () => {
  const source = {
    'http.url': 'https://librechat.example/api/artifacts/one',
    'http.method': 'GET',
    'http.response.body': 'artifact-marker',
  };
  expect(isCredentialRequest(source)).toBe(false);
});

it('removes the one-time Discord authorization URL a link acceptance answers with', () => {
  const redirectUrl = `https://discord.com/oauth2/authorize?state=${secret}&code_challenge=${secret}`;
  for (const base of ['', '/base']) {
    const source = {
      'http.url': `https://librechat.example${base}/api/channels/links/accept`,
      'http.method': 'POST',
      'http.request.body': JSON.stringify({ ticket: 'discord.' + secret, revision: 'r' }),
      'http.response.body': JSON.stringify({ ok: true, value: { redirectUrl } }),
    };
    const sanitized = JSON.stringify(sanitizeSpanAttributes(source));
    expect(sanitized).not.toContain(secret);
    expect(sanitized).not.toContain('discord.com/oauth2');
  }
});

it('removes the Discord linking code a preview or acceptance answers with', () => {
  const pin = 'K7QF2M';
  for (const base of ['', '/base', '/librechat'])
    for (const route of ['preview', 'preview/', 'accept']) {
      const source = {
        'http.url': `https://librechat.example${base}/api/channels/links/${route}?retry=true`,
        'http.method': 'POST',
        'http.request.body': JSON.stringify({ ticket: 'discord.' + secret }),
        'http.response.body': JSON.stringify({
          ok: true,
          value: { state: 'accepted', nextStep: 'modal_pin', pin },
        }),
      };
      expect(isCredentialRequest(source)).toBe(true);
      const sanitized = JSON.stringify(sanitizeSpanAttributes(source));
      expect(sanitized).not.toContain(pin);
      expect(sanitized).not.toContain(secret);
    }
});

it.each([
  '/api/messages?search=synthetic',
  '/app/api/convos//?%73earch=synthetic',
  '/api/messages/?search%5B0%5D=synthetic',
])('withholds search bodies before URL sanitization for %s', (url) => {
  const source = {
    'http.url': url,
    'http.request.body': 'request-marker',
    'http.response.body': 'response-marker',
    'http.status_code': 200,
  };
  expect(sanitizeSpanAttributes(source)).toEqual({
    'http.url': url.split('?')[0],
    'http.status_code': 200,
  });
});

it.each([
  // Message text routes: withheld only when message redaction is active.
  ['/api/agents/chat', false, true],
  ['/app/api/agents/chat/openAI', false, true],
  ['/api/agents/chat/stream/chat%2F123/', false, true],
  ['/api/agents/chat/status/convo-1', false, true],
  ['/api/agents/chat/resume', false, true],
  ['/api/agents/chat/steer', false, true],
  ['/api/agents/chat/queued-turns/v3', false, true],
  ['/api/agents/chat/compact', false, true],
  ['/api/agents/chat/abort', false, true],
  ['/api/agents/v1/chat/completions', false, true],
  ['/app/api/agents/v1/chat/completions/chatcmpl%2F1/messages/', false, true],
  ['/api/agents/v1/responses', false, true],
  ['/api/agents/v1/responses/resp%2F1/cancel', false, true],
  ['/api/agents/v1/events', false, true],
  ['/api/agents/v1/events/evt%2F1/', false, true],
  ['/api/agents/responses/resp-1/review', false, true],
  ['/app/api/agents/responses/resp%2F1/cancel/', false, true],
  ['/api/agents/a2a/v1/agent-1', false, true],
  ['/api/agents/events/subscriptions', false, true],
  ['/app/api/agents/events/subscriptions/sub%2F1/test/', false, true],
  ['/api/messages', false, true],
  ['/librechat/api/messages/convo-1', false, true],
  ['/api/messages/convo%201/msg%2F1/parts/0', false, true],
  ['/api/messages/branch', false, true],
  ['/api/messages/artifact/msg-1', false, true],
  ['/api/messages/playground/convo-1', false, true],
  ['/api/convos/fork', false, true],
  ['/api/convos/duplicate/', false, true],
  ['/api/convos/import/jobs/job%2F1', false, true],
  ['/api/convos/parent-1/subagents/thread-1/messages', false, true],
  ['/api/convos/parent%2F1/subagents/thread%2F1/tasks/task%2F1/activity/', false, true],
  ['/api/convos/parent-1/subagents/thread-1/control', false, true],
  ['/api/projects/proj-1/chats/chat-1', false, true],
  ['/app/api/projects/proj%2F1/chats/chat%2F1/continue/', false, true],
  ['/api/traces/convo-1/records', false, true],
  ['/app/api/traces/convo%2F1/records/rec%2F1/', false, true],
  ['/api/insights/conversations', false, true],
  ['/api/agents/tools/calls', false, true],
  ['/api/agents/tools/execute%2Fcode/call/', false, true],
  ['/api/mcp/app-tool-call', false, true],
  ['/app/api/mcp/app-tool-call/', false, true],
  ['/api/schedules', false, true],
  ['/app/api/schedules/sched%2F1/', false, true],
  ['/api/files/speech/stt', false, true],
  ['/api/files/speech/tts', false, true],
  ['/api/files/speech/tts/manual/', false, true],
  ['/api/share/share_1', false, true],
  ['/app/api/share/share%2F1/fork/', false, true],
  // Credential routes: withheld regardless of message redaction.
  ['/api/auth/refresh', true, true],
  ['/librechat/api/messages/convo-1/owner-text', true, true],
  ['/api/share/artifact/Abc_def-0123456789abcdefGHIJKLMN', true, true],
  ['/api/share/share_1/artifacts/one/versions/2', true, true],
  // Ordinary non-text routes: preserved in both modes.
  ['/api/convos', false, false],
  ['/api/convos/convo-1', false, false],
  ['/api/user/preferences', false, false],
  ['/api/agents/v1/models', false, false],
  ['/api/agents/v1/conversations', false, false],
  ['/api/projects/proj-1/files', false, false],
  ['/api/traces/convo-1/availability', false, false],
  ['/api/insights/access', false, false],
  ['/api/agents/tools', false, false],
  ['/api/mcp/tools', false, false],
  ['/api/files/speech/tts/voices', false, false],
  ['/api/messages-extra', false, false],
  ['/api/share-status', false, false],
])(
  'applies message-body withholding for %s (off=%s, on=%s)',
  (pathname, withheldWhenOff, withheldWhenOn) => {
    const requestUrl = `https://librechat.example${pathname}?ignored=1`;
    const source = Object.freeze({
      'http.url': requestUrl,
      'http.method': 'POST',
      'http.status_code': 500,
      'error.message': 'upstream timeout',
      'http.request.body': 'chat-request-body',
      'http.response.body': 'chat-response-body',
    });

    for (const [withholdMessageBodies, expectedWithheld] of [
      [false, withheldWhenOff],
      [true, withheldWhenOn],
    ] as const) {
      const sanitized = sanitizeSpanAttributes(source, false, withholdMessageBodies);
      expect(sanitized['http.url']).toBe(
        pathname.includes('/share/artifact/')
          ? 'https://librechat.example/api/share/artifact/redacted'
          : `https://librechat.example${pathname}`,
      );
      expect(sanitized['http.method']).toBe('POST');
      expect(sanitized['http.status_code']).toBe(500);
      expect(sanitized['error.message']).toBe('upstream timeout');
      if (expectedWithheld) {
        expect(sanitized).not.toHaveProperty('http.request.body');
        expect(sanitized).not.toHaveProperty('http.response.body');
      } else {
        expect(sanitized['http.request.body']).toBe('chat-request-body');
        expect(sanitized['http.response.body']).toBe('chat-response-body');
      }
    }
  },
);

it('honors x-rum-withhold-message-bodies response header on chat spans and removes the internal header', () => {
  const chatSpan = sanitizeSpanAttributes(
    {
      'http.url': 'https://librechat.example/api/agents/chat',
      'http.response.header.x_rum_withhold_message_bodies': ['1'],
      'http.request.body': 'chat-request-body',
      'http.response.body': 'chat-response-body',
    },
    false,
    false,
  );
  expect(chatSpan).toEqual({ 'http.url': 'https://librechat.example/api/agents/chat' });

  const ordinarySpan = sanitizeSpanAttributes(
    {
      'http.url': 'https://librechat.example/api/user/preferences',
      'http.response.header.x_rum_withhold_message_bodies': ['1'],
      'http.request.body': 'ordinary-request-body',
      'http.response.body': 'ordinary-response-body',
    },
    false,
    false,
  );
  expect(ordinarySpan).toEqual({
    'http.url': 'https://librechat.example/api/user/preferences',
    'http.request.body': 'ordinary-request-body',
    'http.response.body': 'ordinary-response-body',
  });
});
