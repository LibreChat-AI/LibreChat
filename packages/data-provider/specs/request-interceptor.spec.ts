/**
 * @jest-environment @happy-dom/jest-environment
 */
import axios from 'axios';
import type { InternalAxiosRequestConfig } from 'axios';
import { setTokenHeader } from '../src/headers-helpers';

/**
 * The response interceptor in request.ts registers at import time when
 * `typeof window !== 'undefined'` (happy-dom provides window).
 *
 * We use axios's built-in request adapter mock to avoid real HTTP calls,
 * and verify the interceptor's behavior by observing whether a 401 triggers
 * a refresh POST or is immediately rejected.
 *
 * happy-dom is used instead of jsdom because it allows overriding
 * window.location via Object.defineProperty, which jsdom 26+ blocks.
 */

const mockAdapter = jest.fn();
let originalAdapter: typeof axios.defaults.adapter;
let savedLocation: Location;
let dataRequest: typeof import('../src/request').default;

type RetryableAdapterConfig = InternalAxiosRequestConfig & { _retry?: boolean };

function createAdapterResponse(config: InternalAxiosRequestConfig, data: unknown = {}) {
  return Promise.resolve({
    data,
    status: 200,
    headers: {},
    config,
  });
}

function create401Error(config: InternalAxiosRequestConfig) {
  return Promise.reject({
    response: { status: 401 },
    config,
  });
}

function getCallsForUrl(urlPart: string) {
  return mockAdapter.mock.calls.filter(([config]) => config.url?.includes(urlPart) === true);
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForAdapterCall(urlPart: string) {
  for (let i = 0; i < 10; i++) {
    if (getCallsForUrl(urlPart).length > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`Adapter was not called for ${urlPart}`);
}

async function waitForAdapterCallCount(urlPart: string, count: number) {
  for (let i = 0; i < 20; i++) {
    if (getCallsForUrl(urlPart).length >= count) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`Adapter was not called ${count} times for ${urlPart}`);
}

async function waitForFetchCall(fetchSpy: jest.SpyInstance) {
  for (let i = 0; i < 10; i++) {
    if (fetchSpy.mock.calls.length > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('fetch was not called');
}

function createJwt(expiresAtMs: number) {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(expiresAtMs / 1000) })).toString(
    'base64url',
  );
  return `header.${payload}.signature`;
}

const unavailableRefreshFailures: Array<[string, (config: InternalAxiosRequestConfig) => unknown]> =
  [
    ['500', (config) => ({ response: { status: 500, data: {} }, config })],
    ['502', (config) => ({ response: { status: 502, data: {} }, config })],
    ['408', (config) => ({ response: { status: 408, data: {} }, config })],
    ['429', (config) => ({ response: { status: 429, data: {} }, config })],
    ['network error', () => new Error('Network Error')],
  ];

beforeAll(async () => {
  originalAdapter = axios.defaults.adapter;
  axios.defaults.adapter = mockAdapter;

  dataRequest = (await import('../src/request')).default;
});

beforeEach(() => {
  mockAdapter.mockReset();
  savedLocation = window.location;
});

afterAll(() => {
  axios.defaults.adapter = originalAdapter;
});

afterEach(() => {
  delete axios.defaults.headers.common['Authorization'];
  window.localStorage.clear();
  delete (window as Window & { __librechatAuthRecovery?: unknown }).__librechatAuthRecovery;
  Object.defineProperty(window, 'location', {
    value: savedLocation,
    writable: true,
    configurable: true,
  });
});

function setWindowLocation(overrides: Partial<Location>) {
  Object.defineProperty(window, 'location', {
    value: { ...window.location, ...overrides },
    writable: true,
    configurable: true,
  });
}

function setTrackedWindowLocation(overrides: Partial<Location>) {
  let href = overrides.href ?? window.location.href;
  const hrefWrites: string[] = [];
  Object.defineProperty(window, 'location', {
    value: {
      ...window.location,
      ...overrides,
      get href() {
        return href;
      },
      set href(value: string) {
        hrefWrites.push(value);
        href = value;
      },
    },
    writable: true,
    configurable: true,
  });
  return hrefWrites;
}

describe('axios 401 interceptor — Authorization header guard', () => {
  it('skips refresh and rejects when Authorization header is cleared', async () => {
    expect.assertions(1);
    setTokenHeader(undefined);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/messages', headers: {} },
    });

    try {
      await axios.get('/api/messages');
    } catch {
      // expected rejection
    }

    expect(mockAdapter).toHaveBeenCalledTimes(1);
  });

  it('attempts refresh on shared link page even without Authorization header', async () => {
    expect.assertions(2);
    setTokenHeader(undefined);

    setWindowLocation({
      href: 'http://localhost/share/abc123',
      pathname: '/share/abc123',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/share/abc123', method: 'get', headers: {} },
    });

    mockAdapter.mockResolvedValueOnce({
      data: { token: 'new-token' },
      status: 200,
      headers: {},
      config: {},
    });

    mockAdapter.mockResolvedValueOnce({
      data: { sharedLink: {} },
      status: 200,
      headers: {},
      config: {},
    });

    try {
      await axios.get('/api/share/abc123');
    } catch {
      // may reject depending on exact flow
    }

    expect(mockAdapter.mock.calls.length).toBe(3);

    const refreshCall = mockAdapter.mock.calls[1];
    expect(refreshCall[0].url).toContain('api/auth/refresh');
  });

  it('attempts refresh for the share fork POST even without Authorization header', async () => {
    expect.assertions(2);
    setTokenHeader(undefined);

    setWindowLocation({
      href: 'http://localhost/share/abc123',
      pathname: '/share/abc123',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/share/abc123/fork', method: 'post', headers: {} },
    });

    mockAdapter.mockResolvedValueOnce({
      data: { token: 'new-token' },
      status: 200,
      headers: {},
      config: {},
    });

    mockAdapter.mockResolvedValueOnce({
      data: { conversation: {}, messages: [] },
      status: 201,
      headers: {},
      config: {},
    });

    try {
      await axios.post('/api/share/abc123/fork');
    } catch {
      // may reject depending on exact flow
    }

    expect(mockAdapter.mock.calls.length).toBe(3);
    expect(mockAdapter.mock.calls[1][0].url).toContain('api/auth/refresh');
  });

  it('does not refresh or redirect for unrelated 401s on public shared link pages', async () => {
    expect.assertions(2);
    setTokenHeader(undefined);

    setWindowLocation({
      href: 'http://localhost/share/abc123',
      pathname: '/share/abc123',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/mcp/servers', headers: {} },
    });

    try {
      await axios.get('/api/mcp/servers');
    } catch {
      // expected rejection
    }

    expect(mockAdapter).toHaveBeenCalledTimes(1);
    expect(window.location.href).toBe('http://localhost/share/abc123');
  });

  it('does not treat nested share routes as public shared link pages', async () => {
    expect.assertions(1);
    setTokenHeader(undefined);

    setWindowLocation({
      href: 'http://localhost/foo/share/abc123',
      pathname: '/foo/share/abc123',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/share/abc123', method: 'get', headers: {} },
    });

    try {
      await axios.get('/api/share/abc123');
    } catch {
      // expected rejection
    }

    expect(mockAdapter).toHaveBeenCalledTimes(1);
  });

  it('does not treat nested API share paths as shared message requests', async () => {
    expect.assertions(1);
    setTokenHeader(undefined);

    setWindowLocation({
      href: 'http://localhost/share/abc123',
      pathname: '/share/abc123',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/foo/api/share/abc123', method: 'get', headers: {} },
    });

    try {
      await axios.get('/foo/api/share/abc123');
    } catch {
      // expected rejection
    }

    expect(mockAdapter).toHaveBeenCalledTimes(1);
  });

  it('does not bypass guard when share/ appears only in query params', async () => {
    expect.assertions(1);
    setTokenHeader(undefined);

    setWindowLocation({
      href: 'http://localhost/c/chat?ref=share/token',
      pathname: '/c/chat',
      search: '?ref=share/token',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/messages', headers: {} },
    });

    try {
      await axios.get('/api/messages');
    } catch {
      // expected rejection
    }

    expect(mockAdapter).toHaveBeenCalledTimes(1);
  });

  it('redirects to login with redirect_to when unauthenticated on share page and refresh fails', async () => {
    expect.assertions(1);
    setTokenHeader(undefined);

    setWindowLocation({
      href: 'http://localhost/share/abc123',
      pathname: '/share/abc123',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/share/abc123', method: 'get', headers: {} },
    });

    mockAdapter.mockResolvedValueOnce({
      data: { token: '' },
      status: 200,
      headers: {},
      config: {},
    });

    try {
      await axios.get('/api/share/abc123');
    } catch {
      // expected rejection
    }

    expect(window.location.href).toBe('/login?redirect_to=%2Fshare%2Fabc123');
  });

  it('redirects to login when the share fork refresh itself fails (stale session)', async () => {
    expect.assertions(1);
    setTokenHeader(undefined);

    setWindowLocation({
      href: 'http://localhost/share/abc123',
      pathname: '/share/abc123',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/share/abc123/fork', method: 'post', headers: {} },
    });

    mockAdapter.mockRejectedValueOnce({
      response: { status: 403 },
      config: { url: '/api/auth/refresh', method: 'post', headers: {} },
    });

    try {
      await axios.post('/api/share/abc123/fork');
    } catch {
      // expected rejection
    }

    expect(window.location.href).toBe('/login?redirect_to=%2Fshare%2Fabc123');
  });

  describe('while a failed logout is pending', () => {
    const shareRequests: [string, () => Promise<unknown>, string, string][] = [
      ['shared messages', () => axios.get('/api/share/abc123'), '/api/share/abc123', 'get'],
      ['share fork', () => axios.post('/api/share/abc123/fork'), '/api/share/abc123/fork', 'post'],
    ];

    it.each(shareRequests)(
      'sends the %s viewer to login without a refresh',
      async (_label, send, url, method) => {
        setTokenHeader(undefined);
        dataRequest.setLogoutPendingCheck(() => true);
        setWindowLocation({
          href: 'http://localhost/share/abc123',
          pathname: '/share/abc123',
          search: '',
          hash: '',
        } as Partial<Location>);
        mockAdapter.mockRejectedValueOnce({
          response: { status: 401 },
          config: { url, method, headers: {} },
        });

        await expect(send()).rejects.toBeDefined();

        expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(0);
        expect(window.location.href).toBe('/login?redirect_to=%2Fshare%2Fabc123');
      },
    );

    it('lets a missing share reach the page without a redirect', async () => {
      setTokenHeader(undefined);
      dataRequest.setLogoutPendingCheck(() => true);
      setWindowLocation({
        href: 'http://localhost/share/abc123',
        pathname: '/share/abc123',
        search: '',
        hash: '',
      } as Partial<Location>);
      mockAdapter.mockRejectedValueOnce({
        response: { status: 404 },
        config: { url: '/api/share/abc123', method: 'get', headers: {} },
      });

      await expect(axios.get('/api/share/abc123')).rejects.toMatchObject({
        response: { status: 404 },
      });

      expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(0);
      expect(window.location.href).toBe('http://localhost/share/abc123');
    });

    it('still refreshes the share request when no logout is pending', async () => {
      setTokenHeader(undefined);
      dataRequest.setLogoutPendingCheck(() => false);
      setWindowLocation({
        href: 'http://localhost/share/abc123',
        pathname: '/share/abc123',
        search: '',
        hash: '',
      } as Partial<Location>);
      mockAdapter.mockRejectedValueOnce({
        response: { status: 401 },
        config: { url: '/api/share/abc123', method: 'get', headers: {} },
      });
      mockAdapter.mockResolvedValueOnce({
        data: { token: '' },
        status: 200,
        headers: {},
        config: {},
      });

      await expect(axios.get('/api/share/abc123')).rejects.toBeDefined();

      expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
    });
  });

  it('redirects to login with redirect_to when authenticated and refresh returns no token on share page', async () => {
    expect.assertions(1);
    setTokenHeader('some-token');

    setWindowLocation({
      href: 'http://localhost/share/abc123',
      pathname: '/share/abc123',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/share/abc123', method: 'get', headers: {} },
    });

    mockAdapter.mockResolvedValueOnce({
      data: { token: '' },
      status: 200,
      headers: {},
      config: {},
    });

    try {
      await axios.get('/api/share/abc123');
    } catch {
      // expected rejection
    }

    expect(window.location.href).toBe('/login?redirect_to=%2Fshare%2Fabc123');
  });

  it('redirects to login with redirect_to when refresh returns no token on regular page', async () => {
    expect.assertions(1);
    setTokenHeader('some-token');

    setWindowLocation({
      href: 'http://localhost/c/some-conversation',
      pathname: '/c/some-conversation',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/messages', headers: {} },
    });

    mockAdapter.mockResolvedValueOnce({
      data: { token: '' },
      status: 200,
      headers: {},
      config: {},
    });

    try {
      await axios.get('/api/messages');
    } catch {
      // expected rejection
    }

    expect(window.location.href).toBe('/login?redirect_to=%2Fc%2Fsome-conversation');
  });

  it('redirects to plain /login without redirect_to when already on a login path', async () => {
    expect.assertions(1);
    setTokenHeader('some-token');

    setWindowLocation({
      href: 'http://localhost/login/2fa',
      pathname: '/login/2fa',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/messages', headers: {} },
    });

    mockAdapter.mockResolvedValueOnce({
      data: { token: '' },
      status: 200,
      headers: {},
      config: {},
    });

    try {
      await axios.get('/api/messages');
    } catch {
      // expected rejection
    }

    expect(window.location.href).toBe('/login');
  });

  it('attempts refresh when Authorization header is present', async () => {
    expect.assertions(2);
    setTokenHeader('valid-token');

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/messages', headers: {}, _retry: false },
    });

    mockAdapter.mockResolvedValueOnce({
      data: { token: 'new-token' },
      status: 200,
      headers: {},
      config: {},
    });

    mockAdapter.mockResolvedValueOnce({
      data: { messages: [] },
      status: 200,
      headers: {},
      config: {},
    });

    try {
      await axios.get('/api/messages');
    } catch {
      // may reject depending on exact flow
    }

    expect(mockAdapter.mock.calls.length).toBe(3);

    const refreshCall = mockAdapter.mock.calls[1];
    expect(refreshCall[0].url).toContain('api/auth/refresh');
  });

  it('coalesces concurrent 401 responses into one refresh and retries with the new token', async () => {
    expect.assertions(3);
    setTokenHeader('expired-token');

    mockAdapter.mockImplementation((config: RetryableAdapterConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return createAdapterResponse(config, { token: 'new-token' });
      }
      if (config._retry === true) {
        return createAdapterResponse(config, { ok: true });
      }
      return create401Error(config);
    });

    const responses = await Promise.all([
      axios.get('/api/messages'),
      axios.get('/api/convos'),
      axios.get('/api/files'),
    ]);

    expect(responses.map((response) => response.data)).toEqual([
      { ok: true },
      { ok: true },
      { ok: true },
    ]);

    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
    expect(
      mockAdapter.mock.calls
        .filter(([config]) => (config as RetryableAdapterConfig)._retry === true)
        .every(([config]) => config.headers?.Authorization === 'Bearer new-token'),
    ).toBe(true);
  });

  it('holds new requests behind an in-flight auth recovery', async () => {
    expect.assertions(4);
    setTokenHeader('expired-token');
    const refresh = createDeferred<string>();

    mockAdapter.mockImplementation((config: RetryableAdapterConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return refresh.promise.then((token) => createAdapterResponse(config, { token }));
      }
      if (config.url === '/api/messages' && config._retry !== true) {
        return create401Error(config);
      }
      return createAdapterResponse(config, { ok: true });
    });

    const firstRequest = axios.get('/api/messages');
    await waitForAdapterCall('/api/auth/refresh');

    const secondRequest = axios.get('/api/projects');
    await Promise.resolve();

    expect(getCallsForUrl('/api/projects')).toHaveLength(0);

    refresh.resolve('new-token');
    const responses = await Promise.all([firstRequest, secondRequest]);
    expect(responses.map((response) => response.data)).toEqual([{ ok: true }, { ok: true }]);

    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
    expect(getCallsForUrl('/api/projects')[0][0].headers?.Authorization).toBe('Bearer new-token');
  });

  it('redirects once when a burst of 401s cannot refresh a token', async () => {
    expect.assertions(3);
    setTokenHeader('expired-token');
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return createAdapterResponse(config, { token: '' });
      }
      return create401Error(config);
    });

    await Promise.allSettled([
      axios.get('/api/messages'),
      axios.get('/api/convos'),
      axios.get('/api/files'),
    ]);

    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
    expect(hrefWrites).toHaveLength(1);
    expect(hrefWrites[0]).toBe('/login?redirect_to=%2Fc%2Frace');
  });

  it('settles concurrent idle-tab requests and preserves the deep link when the session is gone', async () => {
    setTokenHeader('expired-token');
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/c/resume?view=chat',
      pathname: '/c/resume',
      search: '?view=chat',
      hash: '',
    });
    const events: string[] = [];
    const listener = (event: Event) => events.push((event as CustomEvent).detail.state);
    window.addEventListener('authRecovery', listener);
    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return Promise.reject({
          response: { status: 401, data: { code: 'OPENID_SESSION_MISSING' } },
          config,
        });
      }
      return create401Error(config);
    });
    try {
      const results = await Promise.allSettled([
        axios.get('/api/messages'),
        axios.get('/api/convos'),
        axios.get('/api/files'),
      ]);
      expect(results.every((result) => result.status === 'rejected')).toBe(true);
      expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
      expect(hrefWrites).toEqual(['/login?redirect_to=%2Fc%2Fresume%3Fview%3Dchat']);
      expect(events).toEqual(['started', 'finished']);
    } finally {
      window.removeEventListener('authRecovery', listener);
    }
  });

  it('keeps redirect deduping when the storage timestamp is corrupted', async () => {
    expect.assertions(2);
    setTokenHeader('expired-token');
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return createAdapterResponse(config, { token: '' });
      }
      return create401Error(config);
    });

    await axios.get('/api/messages').catch(() => undefined);
    window.localStorage.setItem('librechat.auth.redirect.startedAt', 'not-a-number');
    await axios.get('/api/convos').catch(() => undefined);

    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
    expect(hrefWrites).toEqual(['/login?redirect_to=%2Fc%2Frace']);
  });

  it('refreshes a near-expiry bearer token before sending a request', async () => {
    expect.assertions(4);
    setTokenHeader(createJwt(Date.now() + 60_000));

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return createAdapterResponse(config, { token: 'fresh-token' });
      }
      return createAdapterResponse(config, { ok: true });
    });

    const response = await axios.get('/api/messages');

    expect(response.data).toEqual({ ok: true });

    expect(mockAdapter.mock.calls[0][0].url).toContain('/api/auth/refresh');
    expect(mockAdapter.mock.calls[1][0].url).toBe('/api/messages');
    expect(mockAdapter.mock.calls[1][0].headers?.Authorization).toBe('Bearer fresh-token');
  });

  it('uses shared proactive refresh for authenticated fetch requests', async () => {
    expect.assertions(4);
    setTokenHeader(createJwt(Date.now() + 60_000));

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return createAdapterResponse(config, { token: 'fresh-token' });
      }
      return createAdapterResponse(config, { ok: true });
    });
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );

    await dataRequest.authenticatedFetch('/api/files', {
      method: 'POST',
      body: new FormData(),
      headers: { Accept: 'text/event-stream' },
    });

    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const uploadHeaders = new Headers(fetchSpy.mock.calls[0][1]?.headers);
    expect(uploadHeaders.get('Authorization')).toBe('Bearer fresh-token');
    expect(uploadHeaders.get('Accept')).toBe('text/event-stream');
  });

  it('refreshes and retries an authenticated fetch request after a 401', async () => {
    expect.assertions(4);
    setTokenHeader('expired-token');

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return createAdapterResponse(config, { token: 'fresh-token' });
      }
      return createAdapterResponse(config, { ok: true });
    });
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(
        new Response(null, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      );

    await dataRequest.authenticatedFetch('/api/files', {
      method: 'POST',
      body: new FormData(),
    });

    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const firstHeaders = new Headers(fetchSpy.mock.calls[0][1]?.headers);
    const retriedHeaders = new Headers(fetchSpy.mock.calls[1][1]?.headers);
    expect(firstHeaders.get('Authorization')).toBe('Bearer expired-token');
    expect(retriedHeaders.get('Authorization')).toBe('Bearer fresh-token');
  });

  /**
   * A burst of requests leaves with one bearer, and some of their 401s are delivered only after
   * the refresh the first 401 started has settled. Those describe a bearer that is already gone.
   */
  it('replays a 401 that carried a superseded bearer without a second refresh', async () => {
    expect.assertions(5);
    setTokenHeader('expired-token');
    const lateRejection = createDeferred<void>();
    const sentBearers: Record<string, string[]> = {};
    const recoveryStates: string[] = [];
    const recordRecovery = (event: Event) => {
      recoveryStates.push((event as CustomEvent<{ state: string }>).detail.state);
    };
    window.addEventListener('authRecovery', recordRecovery);

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      const url = config.url ?? '';
      if (url.includes('/api/auth/refresh')) {
        return createAdapterResponse(config, { token: 'new-token' });
      }
      const authorization = String(config.headers?.Authorization);
      (sentBearers[url] ??= []).push(authorization);
      if (authorization !== 'Bearer expired-token') {
        return createAdapterResponse(config, { ok: true });
      }
      if (url === '/api/convos') {
        return lateRejection.promise.then(() => create401Error(config));
      }
      return create401Error(config);
    });

    try {
      const lateRequest = axios.get('/api/convos');
      const recovered = await axios.get('/api/messages');
      lateRejection.resolve();
      const replayed = await lateRequest;

      expect([recovered.data, replayed.data]).toEqual([{ ok: true }, { ok: true }]);
      expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
      expect(sentBearers['/api/messages']).toEqual(['Bearer expired-token', 'Bearer new-token']);
      expect(sentBearers['/api/convos']).toEqual(['Bearer expired-token', 'Bearer new-token']);
      expect(recoveryStates).toEqual(['started', 'finished']);
    } finally {
      window.removeEventListener('authRecovery', recordRecovery);
    }
  });

  it('still refreshes when the replayed request is rejected with the current bearer', async () => {
    expect.assertions(3);
    setTokenHeader('expired-token');
    const lateRejection = createDeferred<void>();
    let refreshes = 0;

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      const url = config.url ?? '';
      if (url.includes('/api/auth/refresh')) {
        refreshes += 1;
        return createAdapterResponse(config, { token: `token-${refreshes}` });
      }
      const authorization = String(config.headers?.Authorization);
      if (url === '/api/convos' && authorization === 'Bearer expired-token') {
        return lateRejection.promise.then(() => create401Error(config));
      }
      if (authorization === 'Bearer token-2') {
        return createAdapterResponse(config, { ok: true });
      }
      if (url === '/api/messages' && authorization === 'Bearer token-1') {
        return createAdapterResponse(config, { ok: true });
      }
      return create401Error(config);
    });

    const lateRequest = axios.get('/api/convos');
    await axios.get('/api/messages');
    lateRejection.resolve();
    const replayed = await lateRequest;

    expect(replayed.data).toEqual({ ok: true });
    expect(refreshes).toBe(2);
    expect(getCallsForUrl('/api/convos')).toHaveLength(3);
  });

  it('replays an authenticated fetch whose bearer was superseded without a second refresh', async () => {
    expect.assertions(4);
    setTokenHeader('expired-token');
    const lateRejection = createDeferred<Response>();

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return createAdapterResponse(config, { token: 'new-token' });
      }
      if (String(config.headers?.Authorization) === 'Bearer expired-token') {
        return create401Error(config);
      }
      return createAdapterResponse(config, { ok: true });
    });
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockReturnValueOnce(lateRejection.promise)
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    const upload = dataRequest.authenticatedFetch('/api/files', { method: 'POST' });
    await axios.get('/api/messages');
    lateRejection.resolve(new Response(null, { status: 401 }));
    const response = await upload;

    expect(response.status).toBe(200);
    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(new Headers(fetchSpy.mock.calls[1][1]?.headers).get('Authorization')).toBe(
      'Bearer new-token',
    );
  });

  it('still refreshes when the replayed fetch is rejected with the current bearer', async () => {
    expect.assertions(4);
    setTokenHeader('expired-token');
    const lateRejection = createDeferred<Response>();
    let refreshes = 0;

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        refreshes += 1;
        return createAdapterResponse(config, { token: `token-${refreshes}` });
      }
      if (String(config.headers?.Authorization) === 'Bearer expired-token') {
        return create401Error(config);
      }
      return createAdapterResponse(config, { ok: true });
    });
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockReturnValueOnce(lateRejection.promise)
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    const upload = dataRequest.authenticatedFetch('/api/files', { method: 'POST' });
    await axios.get('/api/messages');
    lateRejection.resolve(new Response(null, { status: 401 }));
    const response = await upload;

    expect(response.status).toBe(200);
    expect(refreshes).toBe(2);
    expect(new Headers(fetchSpy.mock.calls[1][1]?.headers).get('Authorization')).toBe(
      'Bearer token-1',
    );
    expect(new Headers(fetchSpy.mock.calls[2][1]?.headers).get('Authorization')).toBe(
      'Bearer token-2',
    );
  });

  it('aborts a refresh sent before a session boundary, and not one sent after it', async () => {
    expect.assertions(3);
    const signals: AbortSignal[] = [];
    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      signals.push(config.signal as AbortSignal);
      return new Promise(() => undefined);
    });

    void dataRequest.refreshToken().catch(() => undefined);
    await waitForAdapterCall('/api/auth/refresh');
    dataRequest.advanceAuthGeneration();
    void dataRequest.refreshToken().catch(() => undefined);
    await waitForAdapterCallCount('/api/auth/refresh', 2);

    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
  });

  it('returns a 401 from an earlier session without a replay or a refresh', async () => {
    expect.assertions(3);
    setTokenHeader('account-a-token');
    const firstResponse = createDeferred<Response>();
    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) =>
      createAdapterResponse(config, { token: 'unused-token' }),
    );
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockReturnValueOnce(firstResponse.promise)
      .mockResolvedValue(new Response(null, { status: 200 }));

    const upload = dataRequest.authenticatedFetch('/api/files', { method: 'POST' });
    await waitForFetchCall(fetchSpy);
    dataRequest.advanceAuthGeneration();
    setTokenHeader('account-b-token');
    firstResponse.resolve(new Response(null, { status: 401 }));
    const response = await upload;

    expect(response.status).toBe(401);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(0);
  });

  it('does not wait on the in-flight recovery when the refresh request itself fails', async () => {
    expect.assertions(4);
    setTokenHeader(createJwt(Date.now() + 60_000));
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return create401Error(config);
      }
      return createAdapterResponse(config, { ok: true });
    });

    await expect(axios.get('/api/messages')).rejects.toMatchObject({ code: 'AUTH_SESSION_ENDED' });

    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
    expect(getCallsForUrl('/api/messages')).toHaveLength(0);
    expect(hrefWrites).toEqual(['/login?redirect_to=%2Fc%2Frace']);
  });
});

describe('axios 401 interceptor — temporary session-check unavailability', () => {
  it('rejects without redirecting to login when refresh returns 503', async () => {
    expect.assertions(2);
    setTokenHeader('expired-token');
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);
    const unavailableEvents: Event[] = [];
    const listener = (event: Event) => unavailableEvents.push(event);
    window.addEventListener('authSessionUnavailable', listener);

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return Promise.reject({
          response: { status: 503, data: { code: 'AUTH_SESSION_CHECK_UNAVAILABLE' } },
          config,
        });
      }
      return create401Error(config);
    });

    await axios.get('/api/messages').catch(() => undefined);
    window.removeEventListener('authSessionUnavailable', listener);

    expect(hrefWrites).toHaveLength(0);
    expect(unavailableEvents).toHaveLength(1);
  });

  it.each(unavailableRefreshFailures)(
    'keeps the session and marks the error as unavailable when refresh fails with a %s',
    async (_label, createFailure) => {
      expect.assertions(4);
      setTokenHeader('expired-token');
      const hrefWrites = setTrackedWindowLocation({
        href: 'http://localhost/c/race',
        pathname: '/c/race',
        search: '',
        hash: '',
      } as Partial<Location>);
      const startingGeneration = dataRequest.getAuthGeneration();
      const unavailableEvents: Event[] = [];
      const listener = (event: Event) => unavailableEvents.push(event);
      window.addEventListener('authSessionUnavailable', listener);

      mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
        if (config.url?.includes('/api/auth/refresh') === true) {
          return Promise.reject(createFailure(config));
        }
        return create401Error(config);
      });

      let caughtError: unknown;
      await axios.get('/api/messages').catch((caught) => {
        caughtError = caught;
      });
      window.removeEventListener('authSessionUnavailable', listener);

      expect(hrefWrites).toHaveLength(0);
      expect(unavailableEvents).toHaveLength(1);
      expect(dataRequest.isAuthSessionUnavailableError(caughtError)).toBe(true);
      expect(dataRequest.getAuthGeneration()).toBe(startingGeneration);
    },
  );

  it.each(unavailableRefreshFailures)(
    'keeps the session for an authenticated fetch when refresh fails with a %s',
    async (_label, createFailure) => {
      expect.assertions(3);
      setTokenHeader('expired-token');
      const hrefWrites = setTrackedWindowLocation({
        href: 'http://localhost/c/race',
        pathname: '/c/race',
        search: '',
        hash: '',
      } as Partial<Location>);
      const unavailableEvents: Event[] = [];
      const listener = (event: Event) => unavailableEvents.push(event);
      window.addEventListener('authSessionUnavailable', listener);

      mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) =>
        Promise.reject(createFailure(config)),
      );
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(null, { status: 401 }));

      const response = await dataRequest.authenticatedFetch('/api/files');
      window.removeEventListener('authSessionUnavailable', listener);
      fetchSpy.mockRestore();

      expect(hrefWrites).toHaveLength(0);
      expect(unavailableEvents).toHaveLength(1);
      expect(dataRequest.isAuthSessionUnavailableError(response)).toBe(true);
    },
  );

  it('redirects to login when refresh fails with a 403', async () => {
    expect.assertions(1);
    setTokenHeader('expired-token');
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return Promise.reject({ response: { status: 403, data: {} }, config });
      }
      return create401Error(config);
    });

    await axios.get('/api/messages').catch(() => undefined);

    expect(hrefWrites).toEqual(['/login?redirect_to=%2Fc%2Frace']);
  });

  it('marks the rejected original error as unavailable so a consumer can recognize it', async () => {
    expect.assertions(1);
    setTokenHeader('expired-token');
    setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return Promise.reject({
          response: { status: 503, data: { code: 'AUTH_SESSION_CHECK_UNAVAILABLE' } },
          config,
        });
      }
      return create401Error(config);
    });

    let caughtError: unknown;
    await axios.get('/api/messages').catch((caught) => {
      caughtError = caught;
    });

    expect(dataRequest.isAuthSessionUnavailableError(caughtError)).toBe(true);
  });

  it('does not mark a confirmed denial as unavailable', async () => {
    expect.assertions(1);
    setTokenHeader('expired-token');
    setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return Promise.reject({
          response: { status: 401, data: { code: 'OPENID_SESSION_ENDED' } },
          config,
        });
      }
      return create401Error(config);
    });

    let caughtError: unknown;
    await axios.get('/api/messages').catch((caught) => {
      caughtError = caught;
    });

    expect(dataRequest.isAuthSessionUnavailableError(caughtError)).toBe(false);
  });

  it('still redirects to login for a confirmed denial', async () => {
    expect.assertions(1);
    setTokenHeader('expired-token');
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return Promise.reject({
          response: { status: 401, data: { code: 'OPENID_SESSION_ENDED' } },
          config,
        });
      }
      return create401Error(config);
    });

    await axios.get('/api/messages').catch(() => undefined);

    expect(hrefWrites).toEqual([
      '/login?redirect_to=%2Fc%2Frace&redirect=false&error=OPENID_SESSION_ENDED',
    ]);
  });

  it('keeps the reason from a caller-started refresh when the retry gets a 403 without a code', async () => {
    expect.assertions(2);
    setTokenHeader('expired-token');
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh?retry=true') === true) {
        return Promise.reject({
          response: { status: 403, data: { message: 'No session found' } },
          config,
        });
      }
      if (config.url?.includes('/api/auth/refresh') === true) {
        return Promise.reject({
          response: { status: 401, data: { code: 'OPENID_SESSION_ENDED' } },
          config,
        });
      }
      return create401Error(config);
    });

    await dataRequest.refreshToken().catch(() => undefined);

    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(2);
    expect(hrefWrites).toEqual([
      '/login?redirect_to=%2Fc%2Frace&redirect=false&error=OPENID_SESSION_ENDED',
    ]);
  });
});

describe('axios 401 interceptor — stale auth generation', () => {
  it('ignores a refresh success whose generation was superseded while it was in flight', async () => {
    expect.assertions(2);
    setTokenHeader('expired-token');

    mockAdapter.mockImplementation((config: RetryableAdapterConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        dataRequest.advanceAuthGeneration();
        return createAdapterResponse(config, { token: 'new-token' });
      }
      if (config._retry === true) {
        return createAdapterResponse(config, { ok: true });
      }
      return create401Error(config);
    });

    await axios.get('/api/messages').catch(() => undefined);

    expect(getCallsForUrl('/api/messages')).toHaveLength(1);
    expect(axios.defaults.headers.common['Authorization']).toBe('Bearer expired-token');
  });

  it('ignores a refresh failure whose generation was superseded while it was in flight', async () => {
    expect.assertions(1);
    setTokenHeader('expired-token');
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        dataRequest.advanceAuthGeneration();
        return Promise.reject({
          response: { status: 401, data: { code: 'OPENID_SESSION_ENDED' } },
          config,
        });
      }
      return create401Error(config);
    });

    await axios.get('/api/messages').catch(() => undefined);

    expect(hrefWrites).toHaveLength(0);
  });

  it('starts its own refresh instead of joining one started under a stale generation', async () => {
    expect.assertions(4);
    setTokenHeader('expired-token');
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);
    const staleRefresh = createDeferred<void>();
    let refreshCalls = 0;

    mockAdapter.mockImplementation((config: RetryableAdapterConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        refreshCalls += 1;
        if (refreshCalls === 1) {
          return staleRefresh.promise.then(() => createAdapterResponse(config, { token: '' }));
        }
        return createAdapterResponse(config, { token: 'fresh-token' });
      }
      if (config._retry === true) {
        return createAdapterResponse(config, { ok: true });
      }
      return create401Error(config);
    });

    const accountARequest = axios.get('/api/account-a').catch(() => undefined);
    await waitForAdapterCall('/api/auth/refresh');

    dataRequest.advanceAuthGeneration();

    const accountBResponse = await axios.get('/api/account-b');
    staleRefresh.resolve();
    await accountARequest;

    expect(accountBResponse.data).toEqual({ ok: true });
    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(2);
    expect(axios.defaults.headers.common['Authorization']).toBe('Bearer fresh-token');
    expect(hrefWrites).toHaveLength(0);
  });

  it("starts no third refresh when an older one settles late, and does not replay an earlier session's 401", async () => {
    expect.assertions(4);
    setTokenHeader('expired-token');

    const staleRefresh = createDeferred<void>();
    const newerRefresh = createDeferred<void>();
    const accountCDenial = createDeferred<void>();
    let refreshCalls = 0;

    mockAdapter.mockImplementation((config: RetryableAdapterConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        refreshCalls += 1;
        if (refreshCalls === 1) {
          return staleRefresh.promise.then(() => createAdapterResponse(config, { token: '' }));
        }
        if (refreshCalls === 2) {
          return newerRefresh.promise.then(() =>
            createAdapterResponse(config, { token: 'fresh-token' }),
          );
        }
        return createAdapterResponse(config, { token: 'third-token' });
      }
      if (config._retry === true) {
        return createAdapterResponse(config, { ok: true });
      }
      if (config.url?.includes('/api/account-c') === true) {
        return accountCDenial.promise.then(() => create401Error(config));
      }
      return create401Error(config);
    });

    // Send C before the first refresh starts so the request interceptor lets it through.
    const accountARequest = axios.get('/api/account-a').catch(() => undefined);
    const accountCRequest = axios
      .get('/api/account-c')
      .catch((error: { response?: { status?: number } }) => error);
    await waitForAdapterCall('/api/auth/refresh');

    // Account B signs in while A's refresh is pending.
    dataRequest.advanceAuthGeneration();

    const accountBRequest = axios.get('/api/account-b');
    await waitForAdapterCallCount('/api/auth/refresh', 2);

    staleRefresh.resolve();
    await accountARequest;

    // C was sent in A's session, so its late 401 must not be replayed with B's bearer.
    accountCDenial.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    newerRefresh.resolve();
    const [accountBResponse, accountCResult] = await Promise.all([
      accountBRequest,
      accountCRequest,
    ]);

    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(2);
    expect(accountBResponse.data).toEqual({ ok: true });
    expect(accountCResult).toMatchObject({ response: { status: 401 } });
    expect(getCallsForUrl('/api/account-c')).toHaveLength(1);
  });
});

describe('proactive refresh — failure handling before a request is sent', () => {
  it('ends the session when a proactive refresh is definitively denied (axios path)', async () => {
    expect.assertions(4);
    setTokenHeader(createJwt(Date.now() + 60_000));
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);
    const startingGeneration = dataRequest.getAuthGeneration();

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return Promise.reject({
          response: { status: 401, data: { code: 'OPENID_SESSION_ENDED' } },
          config,
        });
      }
      return createAdapterResponse(config, { ok: true });
    });

    await expect(axios.get('/api/messages')).rejects.toMatchObject({ code: 'AUTH_SESSION_ENDED' });

    expect(getCallsForUrl('/api/messages')).toHaveLength(0);
    expect(hrefWrites).toEqual([
      '/login?redirect_to=%2Fc%2Frace&redirect=false&error=OPENID_SESSION_ENDED',
    ]);
    expect(dataRequest.getAuthGeneration()).toBe(startingGeneration + 1);
  });

  it('starts the proactive refresh without the retry flag, unlike a reactive refresh after a failed refresh', async () => {
    expect.assertions(1);
    setTokenHeader(createJwt(Date.now() + 60_000));

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return createAdapterResponse(config, { token: 'fresh-token' });
      }
      return createAdapterResponse(config, { ok: true });
    });

    await axios.get('/api/messages');

    expect(getCallsForUrl('/api/auth/refresh')[0][0].url).not.toContain('retry=true');
  });

  it('cancels a queued request when a sign-in replaces the session while a denied refresh is in flight', async () => {
    expect.assertions(3);
    setTokenHeader(createJwt(Date.now() + 60_000));
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);
    const refresh = createDeferred<void>();

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return refresh.promise.then(() =>
          Promise.reject({
            response: { status: 401, data: { code: 'OPENID_SESSION_ENDED' } },
            config,
          }),
        );
      }
      return createAdapterResponse(config, { ok: true });
    });

    const firstRequest = axios.get('/api/messages');
    await waitForAdapterCall('/api/auth/refresh');

    dataRequest.advanceAuthGeneration();
    setTokenHeader(createJwt(Date.now() + 120_000));
    refresh.resolve();

    await expect(firstRequest).rejects.toMatchObject({ code: 'AUTH_SESSION_ENDED' });
    expect(getCallsForUrl('/api/messages')).toHaveLength(0);
    expect(hrefWrites).toHaveLength(0);
  });

  it('cancels a queued request when a sign-in replaces the session while the refresh succeeds', async () => {
    expect.assertions(2);
    setTokenHeader(createJwt(Date.now() + 60_000));
    const refresh = createDeferred<void>();

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return refresh.promise.then(() => createAdapterResponse(config, { token: 'old-token' }));
      }
      return createAdapterResponse(config, { ok: true });
    });

    const firstRequest = axios.post('/api/messages', { text: 'queued in the old session' });
    await waitForAdapterCall('/api/auth/refresh');

    dataRequest.advanceAuthGeneration();
    setTokenHeader(createJwt(Date.now() + 120_000));
    refresh.resolve();

    await expect(firstRequest).rejects.toMatchObject({ code: 'AUTH_SESSION_ENDED' });
    expect(getCallsForUrl('/api/messages')).toHaveLength(0);
  });

  it('uses a bearer that a refresh in the same session set while a denied refresh was in flight', async () => {
    expect.assertions(2);
    setTokenHeader(createJwt(Date.now() + 60_000));
    const refresh = createDeferred<void>();

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return refresh.promise.then(() =>
          Promise.reject({ response: { status: 401, data: {} }, config }),
        );
      }
      return createAdapterResponse(config, { ok: true });
    });

    const firstRequest = axios.get('/api/messages');
    await waitForAdapterCall('/api/auth/refresh');

    const sameSessionToken = createJwt(Date.now() + 120_000);
    setTokenHeader(sameSessionToken);
    refresh.resolve();
    const response = await firstRequest;

    expect(response.data).toEqual({ ok: true });
    expect(getCallsForUrl('/api/messages')[0][0].headers?.Authorization).toBe(
      `Bearer ${sameSessionToken}`,
    );
  });

  it('treats a refresh rejection with no error shape as unavailable, not a denial', async () => {
    expect.assertions(2);
    setTokenHeader(createJwt(Date.now() + 60_000));
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return Promise.reject(undefined);
      }
      return createAdapterResponse(config, { ok: true });
    });

    const response = await axios.get('/api/messages');

    expect(response.data).toEqual({ ok: true });
    expect(hrefWrites).toHaveLength(0);
  });

  it('ends the session when a proactive refresh is definitively denied (authenticatedFetch path)', async () => {
    expect.assertions(4);
    setTokenHeader(createJwt(Date.now() + 60_000));
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);
    const startingGeneration = dataRequest.getAuthGeneration();

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return Promise.reject({
          response: { status: 401, data: { code: 'OPENID_SESSION_ENDED' } },
          config,
        });
      }
      return createAdapterResponse(config, { ok: true });
    });
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));

    await expect(
      dataRequest.authenticatedFetch('/api/files', {
        method: 'POST',
        body: new FormData(),
      }),
    ).rejects.toMatchObject({ code: 'AUTH_SESSION_ENDED' });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(hrefWrites).toEqual([
      '/login?redirect_to=%2Fc%2Frace&redirect=false&error=OPENID_SESSION_ENDED',
    ]);
    expect(dataRequest.getAuthGeneration()).toBe(startingGeneration + 1);
  });

  it('dispatches the unavailable event without redirecting when a proactive refresh gets 503', async () => {
    expect.assertions(3);
    setTokenHeader(createJwt(Date.now() + 60_000));
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);
    const unavailableEvents: Event[] = [];
    const listener = (event: Event) => unavailableEvents.push(event);
    window.addEventListener('authSessionUnavailable', listener);

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return Promise.reject({
          response: { status: 503, data: { code: 'AUTH_SESSION_CHECK_UNAVAILABLE' } },
          config,
        });
      }
      return createAdapterResponse(config, { ok: true });
    });

    const response = await axios.get('/api/messages');
    window.removeEventListener('authSessionUnavailable', listener);

    expect(response.data).toEqual({ ok: true });
    expect(hrefWrites).toHaveLength(0);
    expect(unavailableEvents).toHaveLength(1);
  });

  it.each(unavailableRefreshFailures)(
    'keeps the old token and dispatches the unavailable event when a proactive refresh fails with a %s',
    async (_label, createFailure) => {
      expect.assertions(5);
      const oldToken = createJwt(Date.now() + 60_000);
      setTokenHeader(oldToken);
      const hrefWrites = setTrackedWindowLocation({
        href: 'http://localhost/c/race',
        pathname: '/c/race',
        search: '',
        hash: '',
      } as Partial<Location>);
      const startingGeneration = dataRequest.getAuthGeneration();
      const unavailableEvents: Event[] = [];
      const listener = (event: Event) => unavailableEvents.push(event);
      window.addEventListener('authSessionUnavailable', listener);

      mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
        if (config.url?.includes('/api/auth/refresh') === true) {
          return Promise.reject(createFailure(config));
        }
        return createAdapterResponse(config, { ok: true });
      });

      const response = await axios.get('/api/messages');
      window.removeEventListener('authSessionUnavailable', listener);

      expect(response.data).toEqual({ ok: true });
      expect(getCallsForUrl('/api/messages')[0][0].headers?.Authorization).toBe(
        `Bearer ${oldToken}`,
      );
      expect(hrefWrites).toHaveLength(0);
      expect(unavailableEvents).toHaveLength(1);
      expect(dataRequest.getAuthGeneration()).toBe(startingGeneration);
    },
  );

  it.each(unavailableRefreshFailures)(
    'sends an authenticated fetch with the old token when a proactive refresh fails with a %s',
    async (_label, createFailure) => {
      expect.assertions(3);
      const oldToken = createJwt(Date.now() + 60_000);
      setTokenHeader(oldToken);
      const hrefWrites = setTrackedWindowLocation({
        href: 'http://localhost/c/race',
        pathname: '/c/race',
        search: '',
        hash: '',
      } as Partial<Location>);

      mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) =>
        Promise.reject(createFailure(config)),
      );
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(null, { status: 200 }));

      const response = await dataRequest.authenticatedFetch('/api/files');
      const sentHeaders = new Headers(fetchSpy.mock.calls[0][1]?.headers);
      fetchSpy.mockRestore();

      expect(response.status).toBe(200);
      expect(sentHeaders.get('Authorization')).toBe(`Bearer ${oldToken}`);
      expect(hrefWrites).toHaveLength(0);
    },
  );

  it('ends the session when a proactive refresh gets a 403', async () => {
    expect.assertions(2);
    setTokenHeader(createJwt(Date.now() + 60_000));
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return Promise.reject({ response: { status: 403, data: {} }, config });
      }
      return createAdapterResponse(config, { ok: true });
    });

    await expect(axios.get('/api/messages')).rejects.toMatchObject({ code: 'AUTH_SESSION_ENDED' });

    expect(hrefWrites).toEqual(['/login?redirect_to=%2Fc%2Frace']);
  });

  it('joins one proactive refresh across concurrent requests and redirects only once when it is denied', async () => {
    expect.assertions(6);
    setTokenHeader(createJwt(Date.now() + 60_000));
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);
    const refresh = createDeferred<void>();

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return refresh.promise.then(() =>
          Promise.reject({
            response: { status: 401, data: { code: 'OPENID_SESSION_ENDED' } },
            config,
          }),
        );
      }
      return createAdapterResponse(config, { ok: true });
    });

    const firstRequest = axios.get('/api/messages');
    await waitForAdapterCall('/api/auth/refresh');
    const secondRequest = axios.get('/api/convos');

    refresh.resolve();
    await expect(firstRequest).rejects.toMatchObject({ code: 'AUTH_SESSION_ENDED' });
    await expect(secondRequest).rejects.toMatchObject({ code: 'AUTH_SESSION_ENDED' });

    expect(getCallsForUrl('/api/messages')).toHaveLength(0);
    expect(getCallsForUrl('/api/convos')).toHaveLength(0);
    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
    expect(hrefWrites).toEqual([
      '/login?redirect_to=%2Fc%2Frace&redirect=false&error=OPENID_SESSION_ENDED',
    ]);
  });

  it('names and messages a definitive proactive refresh denial as AuthSessionEndedError', async () => {
    expect.assertions(2);
    setTokenHeader(createJwt(Date.now() + 60_000));

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return Promise.reject({
          response: { status: 401, data: { code: 'OPENID_SESSION_ENDED' } },
          config,
        });
      }
      return createAdapterResponse(config, { ok: true });
    });

    const error = await axios.get('/api/messages').catch((caught) => caught);

    expect(error.message).toBe('Auth session ended');
    expect(error.name).toBe('AuthSessionEndedError');
  });

  it('does not redirect or advance the generation again for a proactive denial superseded while in flight', async () => {
    expect.assertions(2);
    setTokenHeader(createJwt(Date.now() + 60_000));
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);
    const startingGeneration = dataRequest.getAuthGeneration();
    const refresh = createDeferred<void>();

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return refresh.promise.then(() =>
          Promise.reject({
            response: { status: 401, data: { code: 'OPENID_SESSION_ENDED' } },
            config,
          }),
        );
      }
      return createAdapterResponse(config, { ok: true });
    });

    const firstRequest = axios.get('/api/messages').catch(() => undefined);
    await waitForAdapterCall('/api/auth/refresh');

    dataRequest.advanceAuthGeneration();
    refresh.resolve();
    await firstRequest;

    expect(hrefWrites).toHaveLength(0);
    expect(dataRequest.getAuthGeneration()).toBe(startingGeneration + 1);
  });

  it('cancels, without the unavailable event, a request whose proactive 503 is superseded while in flight', async () => {
    expect.assertions(2);
    setTokenHeader(createJwt(Date.now() + 60_000));
    const unavailableEvents: Event[] = [];
    const listener = (event: Event) => unavailableEvents.push(event);
    window.addEventListener('authSessionUnavailable', listener);
    const refresh = createDeferred<void>();

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return refresh.promise.then(() =>
          Promise.reject({
            response: { status: 503, data: { code: 'AUTH_SESSION_CHECK_UNAVAILABLE' } },
            config,
          }),
        );
      }
      return createAdapterResponse(config, { ok: true });
    });

    const firstRequest = axios.get('/api/messages');
    await waitForAdapterCall('/api/auth/refresh');

    dataRequest.advanceAuthGeneration();
    refresh.resolve();
    await expect(firstRequest).rejects.toMatchObject({ code: 'AUTH_SESSION_ENDED' });
    window.removeEventListener('authSessionUnavailable', listener);

    expect(unavailableEvents).toHaveLength(0);
  });

  it('also classifies the failure for a request that only joined the flight, not just the owner', async () => {
    expect.assertions(2);
    setTokenHeader(createJwt(Date.now() + 60_000));
    const unavailableEvents: Event[] = [];
    const listener = (event: Event) => unavailableEvents.push(event);
    window.addEventListener('authSessionUnavailable', listener);
    const refresh = createDeferred<void>();

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return refresh.promise.then(() =>
          Promise.reject({
            response: { status: 503, data: { code: 'AUTH_SESSION_CHECK_UNAVAILABLE' } },
            config,
          }),
        );
      }
      return createAdapterResponse(config, { ok: true });
    });

    const firstRequest = axios.get('/api/messages');
    await waitForAdapterCall('/api/auth/refresh');
    const secondRequest = axios.get('/api/convos');

    refresh.resolve();
    const responses = await Promise.all([firstRequest, secondRequest]);
    window.removeEventListener('authSessionUnavailable', listener);

    expect(responses.map((response) => response.data)).toEqual([{ ok: true }, { ok: true }]);
    expect(unavailableEvents).toHaveLength(2);
  });
});

describe('axios 401 interceptor — replay after a successful refresh', () => {
  it.each([404, 500])(
    'returns the replay %s to the caller without changing the session',
    async (status) => {
      expect.assertions(5);
      setTokenHeader('expired-token');
      const hrefWrites = setTrackedWindowLocation({
        href: 'http://localhost/c/race',
        pathname: '/c/race',
        search: '',
        hash: '',
      } as Partial<Location>);
      const startingGeneration = dataRequest.getAuthGeneration();
      const unavailableEvents: Event[] = [];
      const listener = (event: Event) => unavailableEvents.push(event);
      window.addEventListener('authSessionUnavailable', listener);

      mockAdapter.mockImplementation((config: RetryableAdapterConfig) => {
        if (config.url?.includes('/api/auth/refresh') === true) {
          return createAdapterResponse(config, { token: 'fresh-token' });
        }
        if (config._retry === true) {
          return Promise.reject({ response: { status, data: {} }, config });
        }
        return create401Error(config);
      });

      const caughtError = await axios.get('/api/convos/missing').catch((caught) => caught);
      window.removeEventListener('authSessionUnavailable', listener);

      expect(caughtError).toMatchObject({ response: { status } });
      expect(dataRequest.isAuthSessionUnavailableError(caughtError)).toBe(false);
      expect(unavailableEvents).toHaveLength(0);
      expect(hrefWrites).toHaveLength(0);
      expect(dataRequest.getAuthGeneration()).toBe(startingGeneration);
    },
  );
});

describe('proactive refresh — share pages', () => {
  it('sends the request with the current token instead of redirecting when the refresh is denied', async () => {
    expect.assertions(4);
    const currentToken = createJwt(Date.now() + 60_000);
    setTokenHeader(currentToken);
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/share/share-id',
      pathname: '/share/share-id',
      search: '',
      hash: '',
    } as Partial<Location>);
    const startingGeneration = dataRequest.getAuthGeneration();

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return Promise.reject({ response: { status: 401, data: {} }, config });
      }
      return createAdapterResponse(config, { ok: true });
    });

    const response = await axios.get('/api/share/share-id');

    expect(response.data).toEqual({ ok: true });
    expect(getCallsForUrl('/api/share/share-id')[0][0].headers?.Authorization).toBe(
      `Bearer ${currentToken}`,
    );
    expect(hrefWrites).toHaveLength(0);
    expect(dataRequest.getAuthGeneration()).toBe(startingGeneration);
  });
});
