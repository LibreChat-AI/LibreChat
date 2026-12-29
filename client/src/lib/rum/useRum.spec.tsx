import { act, renderHook, waitFor } from '@testing-library/react';
import {
  dataService,
  reportAppRevision,
  reportRumWithholdMessageBodies,
} from 'librechat-data-provider';
import useRum from './useRum';

const mockGetSessionId = jest.fn<string | undefined, []>();
const mockInit = jest.fn();
const mockStopSessionRecorder = jest.fn();
const mockResumeSessionRecorder = jest.fn();
const mockAddAction = jest.fn();
const mockSetGlobalAttributes = jest.fn();
const mockSetWithholdMessageBodies = jest.fn();
const mockUseGetStartupConfig = jest.fn();
const mockUseAuthContext = jest.fn();
const mockUseLocation = jest.fn();

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      peekStartupConfig: jest.fn(),
    },
  };
});

jest.mock('./browser', () => ({
  __esModule: true,
  default: {
    addAction: (...args: unknown[]) => mockAddAction(...args),
    init: (...args: unknown[]) => mockInit(...args),
    stopSessionRecorder: () => mockStopSessionRecorder(),
    resumeSessionRecorder: () => mockResumeSessionRecorder(),
    getSessionId: () => mockGetSessionId(),
    setGlobalAttributes: (...args: unknown[]) => mockSetGlobalAttributes(...args),
    setWithholdMessageBodies: (...args: unknown[]) => mockSetWithholdMessageBodies(...args),
  },
}));

jest.mock('./diagnostics', () => ({
  discardEarlyRumQueue: jest.fn(),
  queueSpaRouteChange: jest.fn(),
  forwardQueuedAssetEvents: jest.fn(),
  restoreRumEmitter: jest.fn(),
  startRumDiagnostics: jest.fn(),
}));

const { discardEarlyRumQueue, queueSpaRouteChange, restoreRumEmitter, startRumDiagnostics } =
  jest.requireMock('./diagnostics');

jest.mock('./logs', () => ({
  startClientLogs: jest.fn(),
  stopClientLogs: jest.fn(),
}));

const { startClientLogs, stopClientLogs } = jest.requireMock('./logs');

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => mockUseGetStartupConfig(),
}));

jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => mockUseAuthContext(),
}));

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useLocation: () => mockUseLocation(),
}));

describe('useRum', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetSessionId.mockReset();
    mockInit.mockReset();
    mockUseGetStartupConfig.mockReturnValue({ data: undefined, isFetched: false });
    mockUseLocation.mockReturnValue({ pathname: '/c/conversation-123' });
    mockUseAuthContext.mockReturnValue({
      isAuthenticated: true,
      token: 'jwt-token',
      user: {
        id: 'user-123',
        role: 'USER',
        tenantId: 'org-123',
        email: 'user@example.com',
      },
    });
  });

  it('initializes HyperDX public-token RUM with privacy defaults and safe attributes', async () => {
    mockUseGetStartupConfig.mockReturnValue({
      data: {
        rum: {
          provider: 'hyperdx',
          enabled: true,
          url: 'https://rum.example.com',
          serviceName: 'librechat-web',
          authMode: 'publicToken',
          publicToken: 'public-token',
          tracePropagationTargets: ['https://librechat.example.com'],
        },
      },
    });

    renderHook(() => useRum());

    await waitFor(() => {
      expect(mockInit).toHaveBeenCalledWith({
        advancedNetworkCapture: false,
        apiKey: 'public-token',
        consoleCapture: false,
        disableReplay: true,
        maskAllInputs: true,
        maskAllText: true,
        service: 'librechat-web',
        tracePropagationTargets: ['https://librechat.example.com'],
        url: 'https://rum.example.com',
        withholdMessageBodies: true,
      });
    });

    expect(mockSetGlobalAttributes).toHaveBeenCalledWith({
      clientBuildId: 'unknown',
      route: '/c/:conversationId',
      role: 'USER',
      userId: 'user-123',
      orgId: 'org-123',
      serviceName: 'librechat-web',
    });
    expect(mockSetGlobalAttributes).not.toHaveBeenCalledWith(
      expect.objectContaining({ email: 'user@example.com' }),
    );
    expect(startRumDiagnostics).toHaveBeenCalledWith(
      expect.objectContaining({ init: expect.any(Function) }),
      expect.any(Function),
    );
    expect(mockResumeSessionRecorder).not.toHaveBeenCalled();
  });

  it('does not initialize RUM for unsupported auth modes', async () => {
    mockUseGetStartupConfig.mockReturnValue({
      isFetched: true,
      data: {
        rum: {
          provider: 'hyperdx',
          enabled: true,
          url: 'https://rum.example.com/ingest',
          serviceName: 'librechat-web',
          authMode: 'userJwt',
          publicToken: 'public-token',
        },
      },
    });

    renderHook(() => useRum());

    expect(mockInit).not.toHaveBeenCalled();
    expect(discardEarlyRumQueue).toHaveBeenCalled();
  });

  it('captures masked replays only when opted in and stops recording on unmount', async () => {
    mockUseGetStartupConfig.mockReturnValue({
      isFetched: true,
      data: {
        rum: {
          provider: 'hyperdx',
          enabled: true,
          url: '/api/rum',
          serviceName: 'librechat-web',
          authMode: 'proxy',
          sessionReplay: { enabled: true },
          disableReplay: true,
        },
      },
    });

    const { unmount } = renderHook(() => useRum());
    await waitFor(() => expect(mockResumeSessionRecorder).toHaveBeenCalled());
    expect(mockInit).toHaveBeenCalledWith(
      expect.objectContaining({ disableReplay: false, maskAllInputs: true, maskAllText: true }),
    );
    unmount();
    expect(mockStopSessionRecorder).toHaveBeenCalledTimes(1);
  });

  it('honors an explicit replay-off policy over a legacy replay opt-in', async () => {
    mockUseGetStartupConfig.mockReturnValue({
      isFetched: true,
      data: {
        rum: {
          provider: 'hyperdx',
          enabled: true,
          url: '/api/rum',
          serviceName: 'librechat-web',
          authMode: 'proxy',
          sessionReplay: { enabled: false },
          disableReplay: false,
        },
      },
    });
    renderHook(() => useRum());
    await waitFor(() => expect(mockInit).toHaveBeenCalled());
    expect(mockInit).toHaveBeenCalledWith(expect.objectContaining({ disableReplay: true }));
    expect(mockResumeSessionRecorder).not.toHaveBeenCalled();
  });

  it.each([
    '/login',
    '/login/2fa',
    '/login/2fa/setup',
    '/register',
    '/reset-password',
    '/verify',
    '/oauth/success',
  ])('does not start replay on %s even in public-token mode', async (pathname) => {
    mockUseAuthContext.mockReturnValue({ token: undefined, user: undefined });
    mockUseLocation.mockReturnValue({ pathname, search: '?tempToken=fake-login-token' });
    mockUseGetStartupConfig.mockReturnValue({
      isFetched: true,
      data: {
        rum: {
          provider: 'hyperdx',
          enabled: true,
          url: 'https://collector.example',
          serviceName: 'librechat-web',
          authMode: 'publicToken',
          publicToken: 'public-test-key',
          sessionReplay: { enabled: true },
        },
      },
    });
    renderHook(() => useRum());
    await waitFor(() => expect(mockInit).toHaveBeenCalled());
    expect(mockInit).toHaveBeenCalledWith(expect.objectContaining({ disableReplay: true }));
    expect(mockResumeSessionRecorder).not.toHaveBeenCalled();
  });

  it('stops recording on an auth-route transition even while a session token remains present', async () => {
    mockUseGetStartupConfig.mockReturnValue({
      isFetched: true,
      data: {
        rum: {
          provider: 'hyperdx',
          enabled: true,
          url: '/api/rum',
          serviceName: 'librechat-web',
          authMode: 'proxy',
          sessionReplay: { enabled: true },
        },
      },
    });
    const { rerender } = renderHook(() => useRum());
    await waitFor(() => expect(mockResumeSessionRecorder).toHaveBeenCalledTimes(1));
    mockUseLocation.mockReturnValue({
      pathname: '/login/2fa',
      search: '?tempToken=fake-login-token',
    });
    rerender();
    await waitFor(() => expect(mockInit).toHaveBeenCalledTimes(2));
    expect(mockStopSessionRecorder).toHaveBeenCalledTimes(1);
    expect(mockInit).toHaveBeenLastCalledWith(expect.objectContaining({ disableReplay: true }));
    expect(mockResumeSessionRecorder).toHaveBeenCalledTimes(1);
  });

  it('stops recording when proxy authentication is lost', async () => {
    mockUseGetStartupConfig.mockReturnValue({
      isFetched: true,
      data: {
        rum: {
          provider: 'hyperdx',
          enabled: true,
          url: '/api/rum',
          serviceName: 'librechat-web',
          authMode: 'proxy',
          disableReplay: false,
        },
      },
    });

    const { rerender } = renderHook(() => useRum());
    await waitFor(() => expect(mockResumeSessionRecorder).toHaveBeenCalled());
    mockUseAuthContext.mockReturnValue({ token: undefined, user: undefined });
    rerender();
    expect(mockStopSessionRecorder).toHaveBeenCalledTimes(1);
  });

  it('stops an active recorder when replay is disabled in startup config', async () => {
    let rum = {
      provider: 'hyperdx',
      enabled: true,
      url: '/api/rum',
      serviceName: 'librechat-web',
      authMode: 'proxy',
      disableReplay: false,
    };
    mockUseGetStartupConfig.mockImplementation(() => ({ isFetched: true, data: { rum } }));
    const { rerender } = renderHook(() => useRum());
    await waitFor(() => expect(mockResumeSessionRecorder).toHaveBeenCalledTimes(1));

    rum = { ...rum, disableReplay: true };
    rerender();
    await waitFor(() => expect(mockInit).toHaveBeenCalledTimes(2));
    expect(mockStopSessionRecorder).toHaveBeenCalledTimes(1);
    expect(mockResumeSessionRecorder).toHaveBeenCalledTimes(1);
    expect(mockInit).toHaveBeenLastCalledWith(expect.objectContaining({ disableReplay: true }));
  });

  it('does not re-sample general RUM when replay policy changes', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValueOnce(0.1).mockReturnValue(0.9);
    try {
      let rum = {
        provider: 'hyperdx',
        enabled: true,
        url: '/api/rum',
        serviceName: 'librechat-web',
        authMode: 'proxy',
        sessionReplay: { enabled: true },
        sampleRate: 0.5,
      };
      mockUseGetStartupConfig.mockImplementation(() => ({ isFetched: true, data: { rum } }));
      const { rerender } = renderHook(() => useRum());
      await waitFor(() => expect(mockInit).toHaveBeenCalledTimes(1));
      rum = { ...rum, sessionReplay: { enabled: false } };
      rerender();
      await waitFor(() => expect(mockInit).toHaveBeenCalledTimes(2));
      expect(random).toHaveBeenCalledTimes(1);
      expect(mockStopSessionRecorder).toHaveBeenCalledTimes(1);
      expect(mockInit).toHaveBeenLastCalledWith(expect.objectContaining({ disableReplay: true }));
    } finally {
      random.mockRestore();
    }
  });

  it('discards the early RUM queue when sampling excludes the page', async () => {
    mockUseGetStartupConfig.mockReturnValue({
      isFetched: true,
      data: {
        rum: {
          provider: 'hyperdx',
          enabled: true,
          url: 'https://rum.example.com',
          serviceName: 'librechat-web',
          authMode: 'publicToken',
          publicToken: 'public-token',
          sampleRate: 0,
        },
      },
    });

    renderHook(() => useRum());

    expect(mockInit).not.toHaveBeenCalled();
    expect(discardEarlyRumQueue).toHaveBeenCalled();
  });

  it('discards and stops route buffering when startup config has no RUM config', async () => {
    mockUseGetStartupConfig.mockReturnValue({
      data: {},
      isFetched: true,
    });

    const { rerender } = renderHook(() => useRum());

    expect(discardEarlyRumQueue).toHaveBeenCalled();

    mockUseLocation.mockReturnValue({ pathname: '/login' });
    rerender();

    expect(queueSpaRouteChange).not.toHaveBeenCalled();
  });

  it('preserves the early RUM queue while proxy mode waits for an auth token', async () => {
    mockUseAuthContext.mockReturnValue({
      isAuthenticated: false,
      token: undefined,
      user: undefined,
    });
    mockUseGetStartupConfig.mockReturnValue({
      isFetched: true,
      data: {
        rum: {
          provider: 'hyperdx',
          enabled: true,
          url: '/api/rum',
          serviceName: 'librechat-web',
          authMode: 'proxy',
        },
      },
    });

    renderHook(() => useRum());

    expect(mockInit).not.toHaveBeenCalled();
    expect(discardEarlyRumQueue).not.toHaveBeenCalled();
  });

  it('restores the RUM emitter when an initialized config becomes valid again', async () => {
    const validRumConfig = {
      provider: 'hyperdx',
      enabled: true,
      url: 'https://rum.example.com',
      serviceName: 'librechat-web',
      authMode: 'publicToken',
      publicToken: 'public-token',
    };
    let rumConfig = validRumConfig;
    mockUseGetStartupConfig.mockImplementation(() => ({
      isFetched: true,
      data: {
        rum: rumConfig,
      },
    }));

    const { rerender } = renderHook(() => useRum());

    await waitFor(() => {
      expect(mockInit).toHaveBeenCalled();
    });

    rumConfig = { ...validRumConfig, enabled: false };
    rerender();

    expect(discardEarlyRumQueue).toHaveBeenCalled();

    rumConfig = { ...validRumConfig };
    rerender();

    expect(restoreRumEmitter).toHaveBeenCalledWith(
      expect.objectContaining({ init: expect.any(Function) }),
    );
  });

  it('initializes proxy RUM with the LibreChat bearer token for same-origin ingest', async () => {
    const fetchMock = jest.fn(
      (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> =>
        Promise.resolve({ ok: true, status: 200 } as Response),
    );
    window.fetch = Object.assign(fetchMock, { preconnect: () => undefined });
    mockUseGetStartupConfig.mockReturnValue({
      isFetched: true,
      data: {
        rum: {
          provider: 'hyperdx',
          enabled: true,
          url: '/api/rum',
          serviceName: 'librechat-web',
          authMode: 'proxy',
        },
      },
    });

    renderHook(() => useRum());

    await waitFor(() => {
      expect(mockInit).toHaveBeenCalledWith({
        advancedNetworkCapture: false,
        apiKey: 'librechat-rum-proxy',
        consoleCapture: false,
        disableReplay: true,
        maskAllInputs: true,
        maskAllText: true,
        service: 'librechat-web',
        tracePropagationTargets: undefined,
        url: '/api/rum',
        withholdMessageBodies: true,
      });
    });

    await window.fetch('/api/rum/v1/traces', { method: 'POST' });

    const headers = fetchMock.mock.calls[0]?.[1]?.headers;
    expect(headers).toBeInstanceOf(Headers);
    expect((headers as Headers).get('authorization')).toBe('Bearer jwt-token');
  });

  it('does not initialize proxy RUM without an authenticated token', async () => {
    mockUseAuthContext.mockReturnValue({
      isAuthenticated: false,
      token: undefined,
      user: undefined,
    });
    mockUseGetStartupConfig.mockReturnValue({
      isFetched: true,
      data: {
        rum: {
          provider: 'hyperdx',
          enabled: true,
          url: '/api/rum',
          serviceName: 'librechat-web',
          authMode: 'proxy',
        },
      },
    });

    renderHook(() => useRum());

    expect(mockInit).not.toHaveBeenCalled();
    expect(discardEarlyRumQueue).not.toHaveBeenCalled();
  });

  it('queues SPA route changes through the shared early RUM channel', async () => {
    mockUseGetStartupConfig.mockReturnValue({
      data: {
        rum: {
          provider: 'hyperdx',
          enabled: true,
          url: 'https://rum.example.com',
          serviceName: 'librechat-web',
          authMode: 'publicToken',
          publicToken: 'public-token',
        },
      },
    });

    const { rerender } = renderHook(() => useRum());

    await waitFor(() => {
      expect(mockInit).toHaveBeenCalled();
    });

    mockUseLocation.mockReturnValue({ pathname: '/login' });
    rerender();

    expect(queueSpaRouteChange).toHaveBeenCalledWith('/c/:conversationId', '/login');
  });
  describe('client logs', () => {
    const proxyRum = {
      provider: 'hyperdx',
      enabled: true,
      url: '/api/rum',
      serviceName: 'librechat-web',
      authMode: 'proxy',
      environment: 'demo',
      clientLogs: true,
    };

    it('starts proxy-mode client logs on the same-origin logs path with the session token', () => {
      mockUseGetStartupConfig.mockReturnValue({ isFetched: true, data: { rum: proxyRum } });

      renderHook(() => useRum());

      expect(startClientLogs).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint: '/api/rum/v1/logs',
          serviceName: 'librechat-web',
          environment: 'demo',
        }),
      );
      const [{ getToken }] = startClientLogs.mock.calls[0];
      expect(getToken()).toBe('jwt-token');
    });

    const currentSessionReader = (): (() => string | undefined) =>
      startClientLogs.mock.calls.at(-1)[0].getSessionId;

    const signInAsNextUser = () => {
      mockUseAuthContext.mockReturnValue({
        isAuthenticated: true,
        token: 'next-user-token',
        user: { id: 'user-456', role: 'USER', tenantId: 'org-456' },
      });
      mockInit.mockImplementationOnce(() => mockGetSessionId.mockReturnValue('sdk-session-next'));
    };

    it('never reads a retired hook SDK session when a new authenticated layout mounts', async () => {
      mockUseGetStartupConfig.mockReturnValue({ isFetched: true, data: { rum: proxyRum } });
      mockGetSessionId.mockReturnValue('sdk-session-prior');
      const first = renderHook(() => useRum());
      await waitFor(() => expect(mockInit).toHaveBeenCalledTimes(1));
      const retiredReader = currentSessionReader();
      expect(retiredReader()).toBe('sdk-session-prior');
      first.unmount();
      signInAsNextUser();
      renderHook(() => useRum());
      expect(retiredReader()).toBeUndefined();
      expect(currentSessionReader()()).toBeUndefined();
      await waitFor(() => expect(mockInit).toHaveBeenCalledTimes(2));
      expect(currentSessionReader()()).toBe('sdk-session-next');
    });

    it('clears SDK correlation on logout and waits for the new login initialization', async () => {
      mockUseGetStartupConfig.mockReturnValue({ isFetched: true, data: { rum: proxyRum } });
      mockGetSessionId.mockReturnValue('sdk-session-prior');
      const { rerender } = renderHook(() => useRum());
      await waitFor(() => expect(mockInit).toHaveBeenCalledTimes(1));
      const priorReader = currentSessionReader();
      mockUseAuthContext.mockReturnValue({ token: undefined, user: undefined });
      rerender();
      expect(priorReader()).toBeUndefined();
      signInAsNextUser();
      rerender();
      expect(currentSessionReader()()).toBeUndefined();
      await waitFor(() => expect(mockInit).toHaveBeenCalledTimes(2));
      expect(currentSessionReader()()).toBe('sdk-session-next');
    });

    it('replaces the exporter before correlating a direct account or tenant switch', async () => {
      mockUseGetStartupConfig.mockReturnValue({ isFetched: true, data: { rum: proxyRum } });
      mockGetSessionId.mockReturnValue('sdk-session-prior');
      const { rerender } = renderHook(() => useRum());
      await waitFor(() => expect(mockInit).toHaveBeenCalledTimes(1));
      const stopCount = stopClientLogs.mock.calls.length;
      signInAsNextUser();
      rerender();
      expect(stopClientLogs.mock.calls.length).toBeGreaterThan(stopCount);
      expect(currentSessionReader()()).toBeUndefined();
      await waitFor(() => expect(mockInit).toHaveBeenCalledTimes(2));
      expect(currentSessionReader()()).toBe('sdk-session-next');
    });

    it('keeps SDK correlation on a same-account token refresh without reinitialization', async () => {
      mockUseGetStartupConfig.mockReturnValue({ isFetched: true, data: { rum: proxyRum } });
      mockGetSessionId.mockReturnValue('sdk-session-current');
      const { rerender } = renderHook(() => useRum());
      await waitFor(() => expect(mockInit).toHaveBeenCalledTimes(1));
      mockUseAuthContext.mockReturnValue({
        token: 'refreshed-token',
        user: { id: 'user-123', role: 'USER', tenantId: 'org-123' },
      });
      rerender();
      expect(currentSessionReader()()).toBe('sdk-session-current');
      expect(startClientLogs.mock.calls.at(-1)[0].getToken()).toBe('refreshed-token');
      await act(async () => undefined);
      expect(mockInit).toHaveBeenCalledTimes(1);
    });

    it('keeps new-login logs on fallback correlation if SDK initialization fails', async () => {
      mockUseGetStartupConfig.mockReturnValue({ isFetched: true, data: { rum: proxyRum } });
      mockGetSessionId.mockReturnValue('sdk-session-prior');
      const first = renderHook(() => useRum());
      await waitFor(() => expect(mockInit).toHaveBeenCalledTimes(1));
      first.unmount();
      mockUseAuthContext.mockReturnValue({ token: 'next-user-token', user: { id: 'user-456' } });
      mockInit.mockImplementationOnce(() => {
        throw new Error('SDK unavailable');
      });
      renderHook(() => useRum());
      await waitFor(() => expect(mockInit).toHaveBeenCalledTimes(2));
      expect(currentSessionReader()()).toBeUndefined();
      expect(startClientLogs.mock.calls.at(-1)[0].getToken()).toBe('next-user-token');
    });

    it('keeps client logs off when the server leaves them disabled', () => {
      mockUseGetStartupConfig.mockReturnValue({
        isFetched: true,
        data: { rum: { ...proxyRum, clientLogs: false } },
      });

      renderHook(() => useRum());

      expect(startClientLogs).not.toHaveBeenCalled();
      expect(stopClientLogs).toHaveBeenCalled();
    });

    it('never starts client logs in public-token mode', () => {
      mockUseGetStartupConfig.mockReturnValue({
        isFetched: true,
        data: {
          rum: {
            ...proxyRum,
            url: 'https://rum.example.com',
            authMode: 'publicToken',
            publicToken: 'public-token',
          },
        },
      });

      renderHook(() => useRum());

      expect(startClientLogs).not.toHaveBeenCalled();
    });

    it('follows RUM session sampling', () => {
      mockUseGetStartupConfig.mockReturnValue({
        isFetched: true,
        data: { rum: { ...proxyRum, sampleRate: 0 } },
      });

      renderHook(() => useRum());

      expect(startClientLogs).not.toHaveBeenCalled();
      expect(stopClientLogs).toHaveBeenCalled();
    });

    it('stops client logs when the session token goes away', () => {
      mockUseGetStartupConfig.mockReturnValue({ isFetched: true, data: { rum: proxyRum } });
      const { rerender } = renderHook(() => useRum());
      expect(startClientLogs).toHaveBeenCalledTimes(1);

      mockUseAuthContext.mockReturnValue({
        isAuthenticated: false,
        token: undefined,
        user: undefined,
      });
      rerender();

      expect(stopClientLogs).toHaveBeenCalled();
    });

    it('stops client logs when the authenticated layout unmounts', () => {
      mockUseGetStartupConfig.mockReturnValue({ isFetched: true, data: { rum: proxyRum } });
      const { unmount } = renderHook(() => useRum());
      stopClientLogs.mockClear();

      unmount();

      expect(stopClientLogs).toHaveBeenCalledTimes(1);
    });

    it('stops client logs when startup config has no RUM config', () => {
      mockUseGetStartupConfig.mockReturnValue({ isFetched: true, data: {} });

      renderHook(() => useRum());

      expect(startClientLogs).not.toHaveBeenCalled();
      expect(stopClientLogs).toHaveBeenCalled();
    });
  });

  it('updates message-body withholding across sign-in, settings changes and sign-out without stale values', async () => {
    const peek = jest.mocked(dataService.peekStartupConfig);
    try {
      const publicRum = {
        provider: 'hyperdx' as const,
        enabled: true,
        url: 'https://rum.example.com',
        serviceName: 'librechat-web',
        authMode: 'publicToken' as const,
        publicToken: 'public-token',
        sessionReplay: { enabled: true },
        advancedNetworkCapture: true,
        withholdMessageBodies: false,
      };
      let startup: { isFetched: boolean; data?: { rum?: typeof publicRum } } = {
        isFetched: true,
        data: { rum: publicRum },
      };
      mockUseAuthContext.mockReturnValue({
        isAuthenticated: false,
        token: undefined,
        user: undefined,
      });
      mockUseGetStartupConfig.mockImplementation(() => startup);
      reportAppRevision('app1.rev1', true);

      const { rerender, unmount } = renderHook(() => useRum());
      await waitFor(() =>
        expect(mockInit).toHaveBeenCalledWith(
          expect.objectContaining({ withholdMessageBodies: false }),
        ),
      );

      // Sign-in transition: startup config is temporarily absent -> fail closed.
      mockUseAuthContext.mockReturnValue({
        isAuthenticated: true,
        token: 'jwt-token',
        user: { id: 'user-1', role: 'USER' },
      });
      startup = { isFetched: false, data: undefined };
      rerender();
      expect(mockSetWithholdMessageBodies).toHaveBeenLastCalledWith(true);

      // Authenticated config arrives -> applies without requiring re-init.
      startup = { isFetched: true, data: { rum: { ...publicRum, withholdMessageBodies: false } } };
      rerender();
      expect(mockSetWithholdMessageBodies).toHaveBeenLastCalledWith(false);

      // Server settings change mid-session -> fail closed immediately, then apply peeked rule.
      peek.mockResolvedValueOnce({
        data: { rum: { ...publicRum, withholdMessageBodies: true } } as never,
        settings: 'rev2',
      });
      act(() => reportAppRevision('app1.rev2'));
      expect(mockSetWithholdMessageBodies).toHaveBeenLastCalledWith(true);
      await waitFor(() => expect(peek).toHaveBeenCalledTimes(1));
      expect(mockSetWithholdMessageBodies).toHaveBeenLastCalledWith(true);

      // Route navigation and remount keep the live peeked rule rather than reverting to stale startupConfig.
      mockUseLocation.mockReturnValue({ pathname: '/c/conversation-456' });
      rerender();
      expect(mockSetWithholdMessageBodies).toHaveBeenLastCalledWith(true);
      const remounted = renderHook(() => useRum());
      await waitFor(() =>
        expect(mockInit).toHaveBeenLastCalledWith(
          expect.objectContaining({ withholdMessageBodies: true }),
        ),
      );
      remounted.unmount();

      // Rolling update mismatch keeps fail-closed mode, then recovers on retry after cooldown.
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(100_000);
      try {
        peek.mockResolvedValueOnce({
          data: { rum: { ...publicRum, withholdMessageBodies: false } } as never,
          settings: 'rev1',
        });
        act(() => reportAppRevision('app1.rev2b'));
        await waitFor(() => expect(peek).toHaveBeenCalledTimes(2));
        expect(mockSetWithholdMessageBodies).toHaveBeenLastCalledWith(true);

        // Retry of the same revision succeeds after cooldown and applies false.
        nowSpy.mockReturnValue(106_000);
        peek.mockResolvedValueOnce({
          data: { rum: { ...publicRum, withholdMessageBodies: false } } as never,
          settings: 'rev2b',
        });
        act(() => reportAppRevision('app1.rev2b'));
        await waitFor(() => expect(mockSetWithholdMessageBodies).toHaveBeenLastCalledWith(false));
      } finally {
        nowSpy.mockRestore();
      }

      // Direct RUM policy header updates mid-session even without x-app-revision (updateNotice: false).
      act(() => reportRumWithholdMessageBodies('1'));
      expect(mockSetWithholdMessageBodies).toHaveBeenLastCalledWith(true);
      act(() => reportRumWithholdMessageBodies('0'));
      expect(mockSetWithholdMessageBodies).toHaveBeenLastCalledWith(false);

      // Replay route transition on an unredacted install does not force a strict cycle.
      mockSetWithholdMessageBodies.mockClear();
      mockInit.mockClear();
      mockUseLocation.mockReturnValue({ pathname: '/login/2fa' });
      rerender();
      await waitFor(() =>
        expect(mockInit).toHaveBeenCalledWith(
          expect.objectContaining({ disableReplay: true, withholdMessageBodies: false }),
        ),
      );
      expect(mockSetWithholdMessageBodies).not.toHaveBeenCalledWith(true);

      // Sign-out clears startupConfig -> immediately resets fail closed.
      mockUseAuthContext.mockReturnValue({
        isAuthenticated: false,
        token: undefined,
        user: undefined,
      });
      startup = { isFetched: false, data: undefined };
      rerender();
      expect(mockSetWithholdMessageBodies).toHaveBeenLastCalledWith(true);
      unmount();

      // Remount after relaxing from revA -> revB still detects restoring revA.
      const strictRum = { ...publicRum, withholdMessageBodies: true };
      mockUseAuthContext.mockReturnValue({
        isAuthenticated: true,
        token: 'jwt-token',
        user: { id: 'user-1', role: 'USER' },
      });
      startup = { isFetched: true, data: { rum: strictRum } };
      mockUseLocation.mockReturnValue({ pathname: '/c/conversation-789' });
      reportAppRevision('app1.revA', true);
      peek.mockClear();
      const firstMount = renderHook(() => useRum());
      await waitFor(() =>
        expect(mockInit).toHaveBeenLastCalledWith(
          expect.objectContaining({ withholdMessageBodies: true }),
        ),
      );
      peek.mockResolvedValueOnce({
        data: { rum: { ...strictRum, withholdMessageBodies: false } } as never,
        settings: 'revB',
      });
      act(() => reportAppRevision('app1.revB'));
      await waitFor(() => expect(mockSetWithholdMessageBodies).toHaveBeenLastCalledWith(false));
      firstMount.unmount();

      const afterRemount = renderHook(() => useRum());
      await waitFor(() =>
        expect(mockInit).toHaveBeenLastCalledWith(
          expect.objectContaining({ withholdMessageBodies: false }),
        ),
      );
      peek.mockResolvedValueOnce({
        data: { rum: { ...strictRum, withholdMessageBodies: true } } as never,
        settings: 'revA',
      });
      act(() => reportAppRevision('app1.revA'));
      expect(mockSetWithholdMessageBodies).toHaveBeenLastCalledWith(true);
      await waitFor(() => expect(peek).toHaveBeenCalledTimes(2));
      afterRemount.unmount();
    } finally {
      peek.mockReset();
      reportAppRevision(undefined, true);
    }
  });
});
