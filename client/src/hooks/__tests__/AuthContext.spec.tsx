/**
 * @jest-environment @happy-dom/jest-environment
 */
import React from 'react';
import axios from 'axios';
import { getDefaultStore } from 'jotai';
import { RecoilRoot, useRecoilValue } from 'recoil';
import { Route, Routes, Navigate, MemoryRouter } from 'react-router-dom';
import { areaDraftsAtom, EMPTY_AREA_DRAFT } from '@librechat/chat/react';
import { render, act, screen, fireEvent, waitFor } from '@testing-library/react';
import { useQuery, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  request,
  FileSources,
  roleDefaults,
  SystemRoles,
  QueryKeys,
  dataService,
  LocalStorageKeys,
  DEFAULT_CLIENT_LIMITS,
  readTwoFactorSetupToken,
  clearTwoFactorSetupToken,
  persistTwoFactorSetupToken,
} from 'librechat-data-provider';
import type { TRole, TUser, TLogoutResponse } from 'librechat-data-provider';
import type { TAuthConfig } from '~/common';
import {
  SESSION_KEY,
  isLogoutPending,
  getCachedTTSAudio,
  markLogoutPending,
  requiresManualSignIn,
  clearLogoutPending,
  setCachedTTSAudio,
  retainFileDeletion,
  getTTSCacheGeneration,
  clearRetainedFileDeletions,
  takeRetainedFileDeletions,
} from '~/utils';
import {
  chatFilterStatusAtom,
  chatFilterTagsAtom,
  chatSortAtom,
  resetChatFilterSessionAtom,
} from '~/components/Conversations/chatFilters';
import { useCodeApprovalModePreference } from '../Agents/codeApprovalPreference';
import { mcpConnectResultsAtom, mcpServerInitStatesAtom } from '~/store/mcp';
import { AuthContextProvider, useAuthContext } from '../AuthContext';
import { useGetRole as useRoleQuery } from '~/data-provider/roles';
import { draftsAtom } from '~/components/Exhibit/edit/store';
import { emptyBook } from '~/components/Exhibit/markup/book';
import { bookAtom } from '~/components/Exhibit/unsent';
import store from '~/store';

const mockNavigate = jest.fn();
jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate,
}));

const mockApiBaseUrl = jest.fn(() => '');

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  setTokenHeader: jest.fn(),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getRole: jest.fn(),
  },
  apiBaseUrl: () => mockApiBaseUrl(),
}));

let mockCapturedLoginOptions: {
  onSuccess: (...args: unknown[]) => void;
  onError: (...args: unknown[]) => void;
};

const mockEndPullRequestSession = jest.fn();
const mockSetPullRequestSessionOwner = jest.fn();
const mockClearTitleGenerationState = jest.fn();
const mockRefreshMutate = jest.fn();
const mockLoginMutate = jest.fn();
let capturedAuthContext: ReturnType<typeof useAuthContext> | undefined;

jest.mock('~/data-provider/PullRequest/queries', () => ({
  endPullRequestSession: jest.fn(() => mockEndPullRequestSession()),
  setPullRequestSessionOwner: jest.fn((userId?: string) => mockSetPullRequestSessionOwner(userId)),
}));

jest.mock('~/data-provider/SSE/queries', () => ({
  clearTitleGenerationState: jest.fn(() => mockClearTitleGenerationState()),
}));

jest.mock('~/data-provider', () => ({
  useLoginUserMutation: jest.fn(
    (options: {
      onSuccess: (...args: unknown[]) => void;
      onError: (...args: unknown[]) => void;
    }) => {
      mockCapturedLoginOptions = options;
      return { mutate: mockLoginMutate };
    },
  ),
  useLogoutUserMutation: jest.requireActual('~/data-provider/Auth/mutations').useLogoutUserMutation,
  useRefreshTokenMutation: jest.fn(() => ({ mutate: mockRefreshMutate })),
  useGetUserQuery: jest.fn(() => ({
    data: undefined,
    isError: false,
    error: null,
  })),
  useGetRole: jest.fn(() => ({ data: null })),
  endPullRequestSession: jest.fn(() => mockEndPullRequestSession()),
  clearTitleGenerationState: jest.fn(() => mockClearTitleGenerationState()),
  setPullRequestSessionOwner: jest.fn((userId?: string) => mockSetPullRequestSessionOwner(userId)),
  useListRoles: jest.fn(() => ({ data: undefined })),
}));

const authConfig: TAuthConfig = { loginRedirect: '/login', test: true };
const adapter = axios.defaults.adapter;

/** A failed logout persists a mark that would keep every later provider signed out, and a sign-in
 * records its account as the owner of the stored choices. */
afterEach(() => {
  axios.defaults.adapter = adapter;
  clearLogoutPending();
  localStorage.clear();
});

function TestConsumer() {
  const ctx = useAuthContext();
  capturedAuthContext = ctx;
  return (
    <div
      data-testid="consumer"
      data-authenticated={ctx.isAuthenticated}
      data-auth-ready={ctx.isAuthReady}
      data-error={ctx.error ?? ''}
      data-roles={JSON.stringify(ctx.roles ?? {})}
    />
  );
}

const dispatchHandoff = (inDocument: boolean) =>
  act(() => {
    window.dispatchEvent(
      new CustomEvent('authRedirectStarted', {
        detail: { href: '/login/2fa/setup', inDocument },
      }),
    );
  });

async function logout(result: TLogoutResponse | Error = { message: 'ok' }, pending?: () => void) {
  const answer = Promise.withResolvers<void>();
  axios.defaults.adapter = async (config) => {
    if (config.url !== '/api/auth/logout') {
      throw new Error(`Unexpected request to ${config.url}`);
    }
    await answer.promise;
    if (result instanceof Error) {
      throw result;
    }
    return { data: result, status: 200, statusText: 'OK', headers: {}, config };
  };
  await act(async () => capturedAuthContext?.logout());
  try {
    pending?.();
  } finally {
    await act(async () => answer.resolve());
  }
}

function renderProvider() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const tree = () => (
    <QueryClientProvider client={queryClient}>
      <RecoilRoot>
        <MemoryRouter>
          <AuthContextProvider authConfig={authConfig}>
            <TestConsumer />
          </AuthContextProvider>
        </MemoryRouter>
      </RecoilRoot>
    </QueryClientProvider>
  );
  const result = render(tree());
  return { ...result, queryClient, rerenderProvider: () => result.rerender(tree()) };
}

/** Renders without test:true so silentRefresh actually runs */
function renderProviderLive(
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  }),
) {
  const result = render(
    <QueryClientProvider client={queryClient}>
      <RecoilRoot>
        <MemoryRouter>
          <AuthContextProvider authConfig={{ loginRedirect: '/login' }}>
            <TestConsumer />
          </AuthContextProvider>
        </MemoryRouter>
      </RecoilRoot>
    </QueryClientProvider>,
  );
  return { ...result, queryClient };
}

function QueriesEnabledProbe() {
  const queriesEnabled = useRecoilValue(store.queriesEnabled);
  return <div data-testid="queries-enabled" data-enabled={String(queriesEnabled)} />;
}

function renderOptionalProvider(options?: {
  initialQueriesEnabled?: boolean;
  queryClient?: QueryClient;
}) {
  const queryClient =
    options?.queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <RecoilRoot
          initializeState={({ set }) => {
            if (options?.initialQueriesEnabled !== undefined) {
              set(store.queriesEnabled, options.initialQueriesEnabled);
            }
          }}
        >
          <MemoryRouter>
            <AuthContextProvider authConfig={{ loginRedirect: '/login', optional: true }}>
              <TestConsumer />
              <QueriesEnabledProbe />
            </AuthContextProvider>
          </MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>,
    ),
  };
}

describe('AuthContextProvider: test mode', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('is ready without starting silent refresh', () => {
    const { getByTestId } = renderProvider();

    expect(getByTestId('consumer')).toHaveAttribute('data-auth-ready', 'true');
    expect(mockRefreshMutate).not.toHaveBeenCalled();
  });

  it('preserves auth context when mutation result objects change without an auth change', () => {
    const { rerenderProvider } = renderProvider();
    const previousContext = capturedAuthContext;

    rerenderProvider();

    expect(capturedAuthContext?.login).toBe(previousContext?.login);
    expect(capturedAuthContext?.logout).toBe(previousContext?.logout);
    expect(capturedAuthContext).toBe(previousContext);
  });
});

describe('AuthContextProvider two-factor login handoff', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    sessionStorage.clear();
    capturedAuthContext = undefined;
    window.history.replaceState({}, '', '/login');
  });

  afterEach(() => {
    sessionStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  it('routes unenrolled users to required setup', () => {
    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onSuccess({
        twoFAPending: true,
        twoFASetupRequired: true,
        tempToken: 'setup-token',
      });
    });

    expect(mockNavigate).toHaveBeenCalledWith('/login/2fa/setup', { replace: true });
    /** The credential is handed over out of band, never through the address bar. */
    expect(readTwoFactorSetupToken()).toBe('setup-token');
  });

  it('retains a non-default destination through setup reload and consumes it after completion', () => {
    window.history.replaceState(
      {},
      '',
      '/login?redirect_to=%2Fc%2Fredirect-lifecycle-proof%3Fmodel%3Dtest',
    );
    const firstRender = renderProvider();

    act(() => {
      mockCapturedLoginOptions.onSuccess({
        twoFAPending: true,
        twoFASetupRequired: true,
        tempToken: 'setup-token',
      });
    });

    expect(sessionStorage.getItem(SESSION_KEY)).toBe('/c/redirect-lifecycle-proof?model=test');
    firstRender.unmount();
    window.history.replaceState({}, '', '/login/2fa/setup');
    renderProvider();

    act(() => {
      capturedAuthContext?.completeAuthentication('auth-token', { id: 'user-1' } as never);
    });

    expect(mockNavigate).toHaveBeenLastCalledWith('/c/redirect-lifecycle-proof?model=test', {
      replace: true,
    });
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull();

    act(() => {
      capturedAuthContext?.completeAuthentication('auth-token', { id: 'user-1' } as never);
    });
    expect(mockNavigate).toHaveBeenLastCalledWith('/c/new', { replace: true });
  });

  it('keeps enrolled users on the existing verification route', () => {
    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onSuccess({
        twoFAPending: true,
        tempToken: 'challenge-token',
      });
    });

    expect(mockNavigate).toHaveBeenCalledWith('/login/2fa?tempToken=challenge-token', {
      replace: true,
    });
  });

  /**
   * An abandoned setup token outlives the screen that staged it, so a later sign-in in the same tab
   * must not leave the previous user's enrollment credential available to finish.
   */
  it('drops an abandoned setup token when the next sign-in succeeds', () => {
    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onSuccess({
        twoFAPending: true,
        twoFASetupRequired: true,
        tempToken: 'abandoned-token',
      });
    });
    expect(readTwoFactorSetupToken()).toBe('abandoned-token');

    act(() => {
      mockCapturedLoginOptions.onSuccess({
        token: 'other-user-token',
        user: { id: 'user-2' },
      });
    });

    expect(readTwoFactorSetupToken()).toBe('');
  });

  it('drops an abandoned setup token when the next sign-in is challenged', () => {
    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onSuccess({
        twoFAPending: true,
        twoFASetupRequired: true,
        tempToken: 'abandoned-token',
      });
    });

    act(() => {
      mockCapturedLoginOptions.onSuccess({
        twoFAPending: true,
        tempToken: 'challenge-token',
      });
    });

    expect(readTwoFactorSetupToken()).toBe('');
  });

  it('drops an abandoned setup token when the next sign-in fails', () => {
    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onSuccess({
        twoFAPending: true,
        twoFASetupRequired: true,
        tempToken: 'abandoned-token',
      });
    });

    act(() => {
      mockCapturedLoginOptions.onError({ response: { status: 401 } });
    });

    expect(readTwoFactorSetupToken()).toBe('');
  });

  it('still hands the fresh credential to a setup that follows another sign-in', () => {
    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onSuccess({
        twoFAPending: true,
        twoFASetupRequired: true,
        tempToken: 'first-token',
      });
    });

    act(() => {
      mockCapturedLoginOptions.onSuccess({
        twoFAPending: true,
        twoFASetupRequired: true,
        tempToken: 'second-token',
      });
    });

    expect(readTwoFactorSetupToken()).toBe('second-token');
  });
});

describe('AuthContextProvider: login onError redirect handling', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.history.replaceState({}, '', '/login');
  });

  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  it('preserves a valid redirect_to param across login failure', () => {
    window.history.replaceState({}, '', '/login?redirect_to=%2Fc%2Fabc123');

    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onError({ message: 'Invalid credentials' });
    });

    expect(mockNavigate).toHaveBeenCalledWith('/login?redirect=false&redirect_to=%2Fc%2Fabc123', {
      replace: true,
    });
  });

  it('drops redirect_to when it contains an absolute URL (open-redirect prevention)', () => {
    window.history.replaceState({}, '', '/login?redirect_to=https%3A%2F%2Fevil.com');

    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onError({ message: 'Invalid credentials' });
    });

    expect(mockNavigate).toHaveBeenCalledWith('/login?redirect=false', { replace: true });
  });

  it('drops redirect_to when it points to /login (recursive redirect prevention)', () => {
    window.history.replaceState({}, '', '/login?redirect_to=%2Flogin');

    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onError({ message: 'Invalid credentials' });
    });

    expect(mockNavigate).toHaveBeenCalledWith('/login?redirect=false', { replace: true });
  });

  it('navigates to manual /login when no redirect_to param exists', () => {
    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onError({ message: 'Server error' });
    });

    expect(mockNavigate).toHaveBeenCalledWith('/login?redirect=false', { replace: true });
  });

  it.each(['auth_cross_origin', 'TWO_FACTOR_FEDERATED_LOGIN_BLOCKED'])(
    'surfaces the recognized %s rejection code instead of the HTTP status message',
    (code) => {
      jest.useFakeTimers();
      const { getByTestId } = renderProvider();

      act(() => {
        mockCapturedLoginOptions.onError({
          message: 'Request failed with status code 403',
          response: { data: { code } },
        });
        jest.advanceTimersByTime(400);
      });

      expect(getByTestId('consumer')).toHaveAttribute('data-error', code);
      jest.useRealTimers();
    },
  );

  it('keeps the HTTP status message for other rejections that carry a code', () => {
    jest.useFakeTimers();
    const { getByTestId } = renderProvider();

    act(() => {
      mockCapturedLoginOptions.onError({
        message: 'Request failed with status code 429',
        response: { data: { message: 'Too many login attempts', code: 'something_else' } },
      });
      jest.advanceTimersByTime(400);
    });

    expect(getByTestId('consumer')).toHaveAttribute(
      'data-error',
      'Request failed with status code 429',
    );
    jest.useRealTimers();
  });

  it('preserves redirect_to with query params and hash', () => {
    const target = '/c/abc123?model=gpt-4#section';
    window.history.replaceState({}, '', `/login?redirect_to=${encodeURIComponent(target)}`);

    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onError({ message: 'Invalid credentials' });
    });

    const navigatedUrl = mockNavigate.mock.calls[0][0] as string;
    const params = new URLSearchParams(navigatedUrl.split('?')[1]);
    expect(decodeURIComponent(params.get('redirect_to')!)).toBe(target);
  });
});

describe('AuthContextProvider — logout onSuccess/onError handling', () => {
  const mockSetTokenHeader = jest.requireMock('librechat-data-provider').setTokenHeader;

  beforeEach(() => {
    jest.clearAllMocks();
    window.history.replaceState({}, '', '/c/some-chat');
  });

  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  it('clears the token before the provider logout redirect arrives', async () => {
    const replaceSpy = jest.spyOn(window.location, 'replace').mockImplementation(() => {});

    renderProvider();
    act(() => capturedAuthContext?.completeAuthentication('token', { id: 'alice' } as TUser));
    expect(capturedAuthContext?.isAuthenticated).toBe(true);

    const redirect = 'https://idp.example.com/logout?id_token_hint=abc';
    await logout({ message: 'ok', redirect }, () => {
      expect(capturedAuthContext?.isAuthenticated).toBe(false);
      expect(mockSetTokenHeader).toHaveBeenLastCalledWith(undefined);
      expect(isLogoutPending()).toBe(true);
      expect(replaceSpy).not.toHaveBeenCalled();
    });

    expect(replaceSpy).toHaveBeenCalledWith(redirect);
    expect(isLogoutPending()).toBe(false);
  });

  it('resets account-scoped chat filters at the logout session boundary', async () => {
    const jotaiStore = getDefaultStore();
    jotaiStore.set(chatFilterStatusAtom, 'archived');
    jotaiStore.set(chatFilterTagsAtom, ['legacy-bookmark']);
    jotaiStore.set(chatSortAtom, { field: 'title', direction: 'asc' });

    renderProvider();

    await logout();

    expect(jotaiStore.get(chatFilterStatusAtom)).toBe('active');
    expect(jotaiStore.get(chatFilterTagsAtom)).toEqual([]);
    expect(jotaiStore.get(chatSortAtom)).toEqual({ field: 'title', direction: 'asc' });
    jotaiStore.set(resetChatFilterSessionAtom);
  });

  it.each([
    ['logout', () => logout()],
    ['a refused session that leaves the page', () => dispatchHandoff(false)],
  ])('drops unsaved artifact text, markup, and image marks on %s', async (_case, end) => {
    const session = getDefaultStore();
    session.set(draftsAtom, { 'account/one': { from: 1, base: 1, files: {} } });
    session.set(bookAtom, emptyBook('account/one:1', { width: 800, height: 600 }));
    session.set(areaDraftsAtom, { 'file-1': { ...EMPTY_AREA_DRAFT, text: 'a red door' } });
    renderProvider();

    await end();

    expect(session.get(draftsAtom)).toEqual({});
    expect(session.get(bookAtom)).toBeNull();
    expect(session.get(areaDraftsAtom)).toEqual({});
  });

  it('clears MCP connection results and pending OAuth at logout', async () => {
    const session = getDefaultStore();
    session.set(mcpConnectResultsAtom, {
      server: { id: 'attempt', configKey: 'user-config', state: 'connected' },
    });
    session.set(mcpServerInitStatesAtom, {
      server: {
        isInitializing: true,
        isCancellable: true,
        oauthUrl: 'https://auth.example.test',
        oauthStartTime: Date.now(),
        connectionDeferred: false,
        failure: null,
        attempt: null,
        removing: null,
      },
    });
    renderProvider();
    await logout();
    expect(session.get(mcpConnectResultsAtom)).toEqual({});
    expect(session.get(mcpServerInitStatesAtom)).toEqual({});
  });

  it('ends the sidebar pull request queue at the logout session boundary', async () => {
    mockEndPullRequestSession.mockClear();
    renderProvider();

    await logout();

    expect(mockEndPullRequestSession).toHaveBeenCalled();
  });

  it('clears module-level title generation state at the logout session boundary', async () => {
    mockClearTitleGenerationState.mockClear();
    renderProvider();

    await logout();

    expect(mockClearTitleGenerationState).toHaveBeenCalled();
  });

  it('does not end the sidebar pull request queue while a session is being established', () => {
    mockEndPullRequestSession.mockClear();
    renderProvider();

    act(() => {
      capturedAuthContext?.completeAuthentication('auth-token', { id: 'user-1' } as never);
    });

    expect(mockEndPullRequestSession).not.toHaveBeenCalled();
  });

  it('does not call window.location.replace when redirect is absent', async () => {
    const replaceSpy = jest.spyOn(window.location, 'replace').mockImplementation(() => {});

    renderProvider();

    await logout();

    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it('does not trigger silentRefresh after OIDC redirect', async () => {
    const replaceSpy = jest.spyOn(window.location, 'replace').mockImplementation(() => {});

    renderProviderLive();
    mockRefreshMutate.mockClear();

    await logout({ message: 'ok', redirect: 'https://idp.example.com/logout?id_token_hint=abc' });

    expect(replaceSpy).toHaveBeenCalled();
    expect(mockRefreshMutate).not.toHaveBeenCalled();
  });
});

describe('AuthContextProvider — silentRefresh post-login redirect', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    sessionStorage.clear();
  });

  afterEach(() => {
    sessionStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  it.each(['empty', 'denied'])('keeps the login entry when refresh is %s', (result) => {
    window.history.replaceState({}, '', '/login?redirect=false');
    renderProviderLive();
    const [, refresh] = mockRefreshMutate.mock.calls[0];
    act(() => {
      if (result === 'empty') {
        refresh.onSuccess({});
      } else {
        refresh.onError({ response: { status: 401 } });
      }
    });
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('sends a signed-in browser from the manual login entry on to chat', () => {
    jest.useFakeTimers();
    try {
      window.history.replaceState({}, '', '/login?redirect=false');
      renderProviderLive();
      const [, refresh] = mockRefreshMutate.mock.calls[0];
      act(() => {
        refresh.onSuccess({ user: { id: '1', role: 'USER' }, token: 'new-token' });
      });
      act(() => {
        jest.advanceTimersByTime(100);
      });
      expect(mockNavigate).toHaveBeenCalledWith('/c/new', { replace: true });
    } finally {
      jest.useRealTimers();
    }
  });

  it('navigates to stored sessionStorage redirect after successful token refresh', () => {
    jest.useFakeTimers();
    sessionStorage.setItem(SESSION_KEY, '/c/new?endpoint=bedrock&model=claude-sonnet-4-6');

    renderProviderLive();

    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'USER' }, token: 'new-token' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(mockNavigate).toHaveBeenCalledWith('/c/new?endpoint=bedrock&model=claude-sonnet-4-6', {
      replace: true,
    });
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull();
    jest.useRealTimers();
  });

  /**
   * A federated sign-in lands here rather than through the login mutation, so the previous user's
   * abandoned enrollment credential has to be dropped on this path too.
   */
  it('drops an abandoned setup token when a refresh sign-in is accepted', () => {
    jest.useFakeTimers();
    persistTwoFactorSetupToken('abandoned-token');

    renderProviderLive();

    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'USER' }, token: 'new-token' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(readTwoFactorSetupToken()).toBe('');
    jest.useRealTimers();
  });

  it('routes an unenrolled refresh session to setup and preserves the requested destination', () => {
    window.history.replaceState({}, '', '/c/requested?model=test#latest');
    renderProviderLive();
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ twoFASetupRequired: true, tempToken: 'setup token' });
    });

    expect(sessionStorage.getItem(SESSION_KEY)).toBe('/c/requested?model=test#latest');
    expect(mockNavigate).toHaveBeenCalledWith('/login/2fa/setup', { replace: true });
    /** Carried verbatim rather than URL-encoded, because it never enters a URL. */
    expect(readTwoFactorSetupToken()).toBe('setup token');
  });

  it('navigates to current URL when no stored redirect exists', () => {
    jest.useFakeTimers();
    window.history.replaceState({}, '', '/c/new');

    renderProviderLive();

    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'USER' }, token: 'new-token' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(mockNavigate).toHaveBeenCalledWith('/c/new', { replace: true });
    jest.useRealTimers();
  });

  it('keeps the enforcement destination when refresh lands on the setup route', () => {
    window.history.replaceState({}, '', '/login/2fa/setup?redirect_to=%2Fc%2Frequested');
    persistTwoFactorSetupToken('setup-token');
    renderProviderLive();
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ twoFASetupRequired: true, tempToken: 'refreshed token' });
    });

    /** Replacing the route again would drop the query holding the only copy of the destination. */
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?redirect_to=%2Fc%2Frequested');
    /** The setup route is not a safe redirect, so it must never be banked as one either. */
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull();
    expect(readTwoFactorSetupToken()).toBe('refreshed token');
  });

  it('stays on the page that asks for a code and checks for no session there', () => {
    window.history.replaceState({}, '', '/login/2fa?tempToken=challenge');
    renderProviderLive();

    expect(mockRefreshMutate).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(capturedAuthContext?.isAuthReady).toBe(true);
    expect(window.location.search).toBe('?tempToken=challenge');
  });

  it('checks for a session on that address without a challenge', () => {
    window.history.replaceState({}, '', '/login/2fa');
    renderProviderLive();

    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
  });

  it('keeps a required setup route mounted when refresh fails after reload', () => {
    window.history.replaceState({}, '', '/login/2fa/setup');
    persistTwoFactorSetupToken('setup-token');
    renderProviderLive();
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onError: (error: Error) => void },
    ];

    act(() => refreshOptions.onError(new Error('No refresh session')));

    expect(mockNavigate).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/login/2fa/setup');
  });

  it('keeps the expired required setup screen mounted when refresh fails without a setup token', () => {
    window.history.replaceState({}, '', '/login/2fa/setup');
    renderProviderLive();
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onError: (error: Error) => void },
    ];

    act(() => refreshOptions.onError(new Error('No refresh session')));

    expect(mockNavigate).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/login/2fa/setup');
  });

  it('keeps a required setup route mounted when refresh returns no token after reload', () => {
    window.history.replaceState({}, '', '/login/2fa/setup');
    persistTwoFactorSetupToken('setup-token');
    renderProviderLive();
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => refreshOptions.onSuccess({}));

    expect(mockNavigate).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/login/2fa/setup');
  });

  it('does not re-trigger silentRefresh after successful redirect', () => {
    jest.useFakeTimers();
    sessionStorage.setItem(SESSION_KEY, '/c/abc?endpoint=bedrock');

    renderProviderLive();

    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];
    mockRefreshMutate.mockClear();

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'USER' }, token: 'new-token' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(mockNavigate).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/c/abc?endpoint=bedrock', { replace: true });
    expect(mockRefreshMutate).not.toHaveBeenCalled();
    jest.useRealTimers();
  });

  it('falls back to current URL for unsafe stored redirect', () => {
    jest.useFakeTimers();
    window.history.replaceState({}, '', '/c/new');
    sessionStorage.setItem(SESSION_KEY, 'https://evil.com/steal');

    renderProviderLive();

    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'USER' }, token: 'new-token' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(mockNavigate).toHaveBeenCalledWith('/c/new', { replace: true });
    expect(mockNavigate).not.toHaveBeenCalledWith('https://evil.com/steal', expect.anything());
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull();
    jest.useRealTimers();
  });
});

describe('AuthContextProvider — optional authentication', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearLogoutPending();
    window.history.replaceState({}, '', '/share/share-1');
  });

  afterEach(() => {
    clearLogoutPending();
    window.history.replaceState({}, '', '/');
  });

  it('keeps a public route visible and public queries enabled when no refresh token exists', () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    queryClient.setQueryData([QueryKeys.sharedStartupConfig, 'share-1'], { appTitle: 'Demo' });
    queryClient.setQueryData([QueryKeys.messages, 'private-convo'], [{ text: 'private' }]);

    renderOptionalProvider({ queryClient });

    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];
    act(() => {
      refreshOptions.onSuccess(undefined);
    });

    expect(mockNavigate).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="consumer"]')).toHaveAttribute(
      'data-auth-ready',
      'true',
    );
    expect(document.querySelector('[data-testid="queries-enabled"]')).toHaveAttribute(
      'data-enabled',
      'true',
    );
    expect(queryClient.getQueryData([QueryKeys.sharedStartupConfig, 'share-1'])).toEqual({
      appTitle: 'Demo',
    });
    expect(queryClient.getQueryData([QueryKeys.messages, 'private-convo'])).toBeUndefined();
  });

  it('keeps a public route visible and public queries enabled when session refresh fails', () => {
    renderOptionalProvider();

    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onError: (error: unknown) => void },
    ];
    act(() => {
      refreshOptions.onError({ response: { status: 401 } });
    });

    expect(mockNavigate).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="consumer"]')).toHaveAttribute(
      'data-auth-ready',
      'true',
    );
    expect(document.querySelector('[data-testid="queries-enabled"]')).toHaveAttribute(
      'data-enabled',
      'true',
    );
  });

  it('re-enables public queries on a public route when settling after a pending logout', () => {
    markLogoutPending();
    renderOptionalProvider({ initialQueriesEnabled: false });

    expect(mockNavigate).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="consumer"]')).toHaveAttribute(
      'data-auth-ready',
      'true',
    );
    expect(document.querySelector('[data-testid="queries-enabled"]')).toHaveAttribute(
      'data-enabled',
      'true',
    );
  });
});

describe('AuthContextProvider — prerendered page', () => {
  const setPrerendering = (value: boolean) =>
    Object.defineProperty(document, 'prerendering', { configurable: true, value });

  beforeEach(() => {
    jest.clearAllMocks();
    setPrerendering(true);
  });

  afterEach(() => {
    delete (document as Document & { prerendering?: boolean }).prerendering;
  });

  it('defers the silent refresh until the prerendered page is shown', () => {
    renderProviderLive();

    expect(mockRefreshMutate).not.toHaveBeenCalled();

    setPrerendering(false);
    act(() => {
      document.dispatchEvent(new Event('prerenderingchange'));
    });

    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
  });
});

describe('AuthContextProvider — silentRefresh subdirectory deployment', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    sessionStorage.clear();
    mockApiBaseUrl.mockReturnValue('/chat');
  });

  afterEach(() => {
    mockApiBaseUrl.mockReturnValue('');
    sessionStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  it('strips base path from window.location.pathname before navigating (prevents /chat/chat doubling)', () => {
    jest.useFakeTimers();
    window.history.replaceState({}, '', '/chat/c/abc123?model=gpt-4');

    renderProviderLive();

    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'USER' }, token: 'new-token' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(mockNavigate).toHaveBeenCalledWith('/c/abc123?model=gpt-4', { replace: true });
    expect(mockNavigate).not.toHaveBeenCalledWith(
      expect.stringContaining('/chat/c/'),
      expect.anything(),
    );
    jest.useRealTimers();
  });

  it('falls back to root when window.location.pathname equals the base path', () => {
    jest.useFakeTimers();
    window.history.replaceState({}, '', '/chat');

    renderProviderLive();

    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'USER' }, token: 'new-token' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(mockNavigate).toHaveBeenCalledWith('/', { replace: true });
    jest.useRealTimers();
  });
});

describe('AuthContextProvider — logout error handling', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.history.replaceState({}, '', '/c/some-chat');
  });

  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  it('clears auth state on logout error without external redirect', async () => {
    const replaceSpy = jest.spyOn(window.location, 'replace').mockImplementation(() => {});
    renderProvider();
    act(() => capturedAuthContext?.completeAuthentication('token', { id: 'alice' } as TUser));
    expect(capturedAuthContext?.isAuthenticated).toBe(true);

    await logout(new Error('Logout failed'));

    expect(replaceSpy).not.toHaveBeenCalled();
    expect(capturedAuthContext?.isAuthenticated).toBe(false);
    expect(isLogoutPending()).toBe(true);
  });
});

describe('AuthContextProvider — custom role detection and fetching', () => {
  const mockUseGetRole = jest.requireMock('~/data-provider').useGetRole;
  const staffPermissions = {
    name: 'STAFF',
    permissions: { PROMPTS: { USE: true, CREATE: false, SHARE: false, SHARE_PUBLIC: false } },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    sessionStorage.clear();
  });

  afterEach(() => {
    sessionStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  it('calls useGetRole with the custom role name and enabled: true for custom role users', () => {
    jest.useFakeTimers();

    renderProviderLive();

    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'STAFF' }, token: 'tok' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    const staffCalls = mockUseGetRole.mock.calls.filter(([name]: [string]) => name === 'STAFF');
    expect(staffCalls.length).toBeGreaterThan(0);
    const lastStaffCall = staffCalls[staffCalls.length - 1];
    expect(lastStaffCall[1]).toEqual(expect.objectContaining({ enabled: true }));

    jest.useRealTimers();
  });

  it('calls useGetRole with enabled: false for USER role users', () => {
    jest.useFakeTimers();

    renderProviderLive();

    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'USER' }, token: 'tok' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    const sentinelCalls = mockUseGetRole.mock.calls.filter(([name]: [string]) => name === '_');
    expect(sentinelCalls.length).toBeGreaterThan(0);
    for (const call of sentinelCalls) {
      expect(call[1]).toEqual(expect.objectContaining({ enabled: false }));
    }

    jest.useRealTimers();
  });

  it('calls useGetRole with enabled: false for ADMIN role users', () => {
    jest.useFakeTimers();

    renderProviderLive();

    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'ADMIN' }, token: 'tok' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    const sentinelCalls = mockUseGetRole.mock.calls.filter(([name]: [string]) => name === '_');
    expect(sentinelCalls.length).toBeGreaterThan(0);
    for (const call of sentinelCalls) {
      expect(call[1]).toEqual(expect.objectContaining({ enabled: false }));
    }

    jest.useRealTimers();
  });

  it('includes custom role data in the roles context map when loaded', () => {
    jest.useFakeTimers();
    mockUseGetRole.mockImplementation((name: string, opts?: { enabled?: boolean }) => {
      if (name === 'STAFF' && opts?.enabled) {
        return { data: staffPermissions };
      }
      return { data: null };
    });

    const { getByTestId } = renderProviderLive();

    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'STAFF' }, token: 'tok' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    const rolesAttr = getByTestId('consumer').getAttribute('data-roles') ?? '{}';
    const roles = JSON.parse(rolesAttr);
    expect(roles).toHaveProperty('STAFF');
    expect(roles.STAFF).toEqual(staffPermissions);

    mockUseGetRole.mockReturnValue({ data: null });
    jest.useRealTimers();
  });
});

describe('AuthContextProvider: enrollment hand-off that keeps the document', () => {
  const mockUseGetUserQuery = jest.requireMock('~/data-provider').useGetUserQuery;

  const lastUserQueryConfig = () => {
    const calls = mockUseGetUserQuery.mock.calls;
    return calls[calls.length - 1][0];
  };

  beforeEach(() => {
    jest.clearAllMocks();
    sessionStorage.clear();
    clearTwoFactorSetupToken();
    capturedAuthContext = undefined;
    window.history.replaceState({}, '', '/c/some-chat');
  });

  afterEach(() => {
    clearRetainedFileDeletions();
    sessionStorage.clear();
    clearTwoFactorSetupToken();
    window.history.replaceState({}, '', '/');
  });

  it('finishes enrollment with a ready session that can retain its own failed deletions', () => {
    clearRetainedFileDeletions();
    const { getByTestId } = renderProviderLive();
    expect(getByTestId('consumer')).toHaveAttribute('data-auth-ready', 'false');

    act(() => {
      capturedAuthContext?.completeAuthentication('auth-token', { id: 'user-1' } as never);
    });
    const deletion = {
      file_id: 'enrolled-user-file',
      embedded: false,
      filepath: '/uploads/user-1/file.txt',
      source: FileSources.local,
    };
    retainFileDeletion(deletion);

    expect(getByTestId('consumer')).toHaveAttribute('data-auth-ready', 'true');
    expect(takeRetainedFileDeletions()).toEqual([deletion]);

    dispatchHandoff(true);
    expect(takeRetainedFileDeletions()).toEqual([]);
    retainFileDeletion(deletion);
    expect(takeRetainedFileDeletions()).toEqual([]);
  });

  /**
   * Where session storage is blocked the hand-off routes in place instead of replacing the
   * document, so this provider stays mounted and the session it redirects away from would live on.
   * An enabled user query leaves for the login page as soon as it fails, which would pull the user
   * off the enrollment the server is demanding.
   */
  it('releases the replaced session so its user query cannot navigate away', () => {
    const jotaiStore = getDefaultStore();
    jotaiStore.set(chatFilterStatusAtom, 'archived');
    jotaiStore.set(chatFilterTagsAtom, ['previous-session']);
    const { getByTestId } = renderProvider();

    act(() => {
      capturedAuthContext?.completeAuthentication('auth-token', { id: 'user-1' } as never);
    });
    expect(getByTestId('consumer').getAttribute('data-authenticated')).toBe('true');
    expect(lastUserQueryConfig()).toEqual(expect.objectContaining({ enabled: true }));

    dispatchHandoff(true);

    expect(getByTestId('consumer').getAttribute('data-authenticated')).toBe('false');
    expect(lastUserQueryConfig()).toEqual(expect.objectContaining({ enabled: false }));
    expect(jotaiStore.get(chatFilterStatusAtom)).toBe('active');
    expect(jotaiStore.get(chatFilterTagsAtom)).toEqual([]);
  });

  /** A replaced document discards the session on its own, so nothing is released early here. */
  it('leaves the session alone when the hand-off replaces the document', () => {
    const { getByTestId } = renderProvider();

    act(() => {
      capturedAuthContext?.completeAuthentication('auth-token', { id: 'user-1' } as never);
    });

    dispatchHandoff(false);

    expect(getByTestId('consumer').getAttribute('data-authenticated')).toBe('true');
    expect(lastUserQueryConfig()).toEqual(expect.objectContaining({ enabled: true }));
  });

  /** With storage blocked the in-memory mirror is the only copy the setup screen can read. */
  it('keeps the setup credential the surviving document is holding', () => {
    renderProvider();

    act(() => {
      capturedAuthContext?.completeAuthentication('auth-token', { id: 'user-1' } as never);
    });
    persistTwoFactorSetupToken('setup-token');

    dispatchHandoff(true);

    expect(readTwoFactorSetupToken()).toBe('setup-token');
  });
});

describe('AuthContextProvider: read-aloud cache at every session end', () => {
  const mockUseGetUserQuery = jest.requireMock('~/data-provider').useGetUserQuery;
  const cacheAudio = () =>
    setCachedTTSAudio('departing', new Blob(['audio']), getTTSCacheGeneration());
  const refreshOptions = () =>
    mockRefreshMutate.mock.calls[0][1] as {
      onSuccess: (data: unknown) => void;
      onError: (error: unknown) => void;
    };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(window.location, 'replace').mockImplementation(() => {});
    cacheAudio();
  });

  afterEach(() => {
    jest.useRealTimers();
    window.history.replaceState({}, '', '/');
  });

  it('empties on logout', async () => {
    renderProvider();
    await logout();
    expect(getCachedTTSAudio('departing')).toBeUndefined();
  });

  it('empties on an IdP logout redirect', async () => {
    renderProvider();
    await logout({ message: 'ok', redirect: 'https://idp.example.com/logout' });
    expect(getCachedTTSAudio('departing')).toBeUndefined();
  });

  it('empties when the logout request fails', async () => {
    renderProvider();
    await logout(new Error('network'));
    expect(getCachedTTSAudio('departing')).toBeUndefined();
  });

  it('empties when the refresh token is denied', () => {
    renderProviderLive();
    act(() =>
      refreshOptions().onError({
        response: { status: 401, data: { code: 'OPENID_SESSION_ENDED' } },
      }),
    );
    expect(getCachedTTSAudio('departing')).toBeUndefined();
  });

  it('keeps the cache when the refresh check is temporarily unavailable', () => {
    renderProviderLive();
    act(() =>
      refreshOptions().onError({
        response: { status: 503, data: { code: 'AUTH_SESSION_CHECK_UNAVAILABLE' } },
      }),
    );
    expect(getCachedTTSAudio('departing')).not.toBeUndefined();
  });

  it('keeps the cache when the refresh check fails with a network error', () => {
    renderProviderLive();
    act(() => refreshOptions().onError(new Error('network error')));
    expect(getCachedTTSAudio('departing')).not.toBeUndefined();
  });

  it('empties when a refresh returns no session', () => {
    renderProviderLive();
    act(() => refreshOptions().onSuccess({}));
    expect(getCachedTTSAudio('departing')).toBeUndefined();
  });

  it('empties when the user query fails', () => {
    mockUseGetUserQuery.mockReturnValue({
      data: undefined,
      isError: true,
      error: new Error('401'),
    });
    renderProvider();
    expect(getCachedTTSAudio('departing')).toBeUndefined();
    mockUseGetUserQuery.mockReturnValue({ data: undefined, isError: false, error: null });
  });

  it('empties when a different account signs in without a logout', () => {
    jest.useFakeTimers();
    renderProviderLive();
    act(() => {
      refreshOptions().onSuccess({ user: { id: 'first', role: 'USER' }, token: 'first-token' });
      jest.advanceTimersByTime(100);
    });
    cacheAudio();
    act(() => {
      capturedAuthContext?.completeAuthentication('second-token', { id: 'second' } as never);
    });
    expect(getCachedTTSAudio('departing')).toBeUndefined();
  });

  it('keeps the cache when the same account signs in again', () => {
    renderProvider();
    act(() => {
      capturedAuthContext?.completeAuthentication('token', { id: 'same' } as never);
    });
    cacheAudio();
    act(() => {
      capturedAuthContext?.completeAuthentication('token-2', { id: 'same' } as never);
    });
    expect(getCachedTTSAudio('departing')).toBeDefined();
  });
});

describe('AuthContextProvider: stored choices belong to one account', () => {
  const setup = `${LocalStorageKeys.LAST_CONVO_SETUP}_0`;
  const approval = LocalStorageKeys.LAST_CODE_APPROVAL_MODE;
  const search = `${LocalStorageKeys.LAST_WEB_SEARCH_TOGGLE_}new`;

  function Approval() {
    return <span data-testid="approval">{useCodeApprovalModePreference().get() ?? 'none'}</span>;
  }

  /** Signs in through the page-load refresh, the way a social or passkey sign-in arrives. That
   * answer names the account by `_id` only. */
  const refreshAs = async (_id: string) => {
    mockRefreshMutate.mockClear();
    request.clearAuthSessionIdentity();
    const view = renderProviderLive();
    const [, options] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];
    await act(async () =>
      options.onSuccess({ user: { _id, role: 'USER' }, token: `${_id}-token` }),
    );
    view.unmount();
  };

  const seed = () => {
    localStorage.setItem(setup, JSON.stringify({ promptPrefix: 'Answer in French' }));
    localStorage.setItem(search, 'true');
    localStorage.setItem(approval, JSON.stringify('fullAccess'));
  };

  beforeEach(() => jest.clearAllMocks());

  it('adopts storage without an owner and keeps it when the same account returns', async () => {
    seed();
    await refreshAs('first');
    await refreshAs('first');

    expect(localStorage.getItem(setup)).not.toBeNull();
    expect(localStorage.getItem(search)).toBe('true');
    expect(localStorage.getItem(approval)).not.toBeNull();
  });

  it('starts a different account with its own choices after a page-load sign-in', async () => {
    await refreshAs('first');
    seed();
    await refreshAs('second');

    expect(localStorage.getItem(setup)).toBeNull();
    expect(localStorage.getItem(search)).toBeNull();
    expect(localStorage.getItem(approval)).toBeNull();
  });

  it('resets a choice already on screen when a different account completes sign-in', async () => {
    renderProvider();
    act(() => {
      capturedAuthContext?.completeAuthentication('token', { id: 'first' } as never);
    });
    seed();
    render(<Approval />);
    expect(screen.getByTestId('approval')).toHaveTextContent('fullAccess');

    await act(async () => {
      capturedAuthContext?.completeAuthentication('token', { id: 'second' } as never);
    });

    expect(screen.getByTestId('approval')).toHaveTextContent('none');
    expect(localStorage.getItem(setup)).toBeNull();
  });
});

describe('AuthContextProvider: browser setup destination', () => {
  const destination = '/code/setup/browser-attempt';
  const authenticated = { token: 'auth-token', user: { id: 'setup-user', role: 'USER' } };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    sessionStorage.clear();
    clearTwoFactorSetupToken();
    capturedAuthContext = undefined;
    window.history.replaceState({}, '', `/login?redirect_to=${encodeURIComponent(destination)}`);
  });

  afterEach(() => {
    jest.useRealTimers();
    sessionStorage.clear();
    clearTwoFactorSetupToken();
    mockApiBaseUrl.mockReturnValue('');
    window.history.replaceState({}, '', '/');
  });

  it('returns password sign-in to the setup without approving it', () => {
    renderProvider();
    act(() => mockCapturedLoginOptions.onSuccess(authenticated));
    act(() => jest.advanceTimersByTime(100));
    expect(mockNavigate).toHaveBeenLastCalledWith(destination, { replace: true });
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull();
  });

  it('retains the destination through the normal 2FA challenge', () => {
    renderProvider();
    act(() => mockCapturedLoginOptions.onSuccess({ twoFAPending: true, tempToken: 'challenge' }));
    expect(sessionStorage.getItem(SESSION_KEY)).toBe(destination);
    window.history.replaceState({}, '', '/login/2fa?tempToken=challenge');
    act(() =>
      capturedAuthContext?.completeAuthentication(authenticated.token, authenticated.user as never),
    );
    expect(mockNavigate).toHaveBeenLastCalledWith(destination, { replace: true });
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull();
  });

  it('retains the destination through mandatory 2FA enrollment and reload', () => {
    const first = renderProvider();
    act(() =>
      mockCapturedLoginOptions.onSuccess({ twoFASetupRequired: true, tempToken: 'enrollment' }),
    );
    expect(sessionStorage.getItem(SESSION_KEY)).toBe(destination);
    first.unmount();
    window.history.replaceState({}, '', '/login/2fa/setup');
    renderProvider();
    act(() =>
      capturedAuthContext?.completeAuthentication(authenticated.token, authenticated.user as never),
    );
    expect(mockNavigate).toHaveBeenLastCalledWith(destination, { replace: true });
  });

  it.each(['OAuth', 'OIDC'])('returns %s silent refresh to the stored setup destination', () => {
    sessionStorage.setItem(SESSION_KEY, destination);
    window.history.replaceState({}, '', '/');
    renderProviderLive();
    const options = mockRefreshMutate.mock.calls[0][1] as { onSuccess: (data: unknown) => void };
    act(() => options.onSuccess(authenticated));
    act(() => jest.advanceTimersByTime(100));
    expect(mockNavigate).toHaveBeenLastCalledWith(destination, { replace: true });
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull();
  });

  it('keeps the exact setup destination when refreshing under a basename', () => {
    mockApiBaseUrl.mockReturnValue('/librechat');
    window.history.replaceState({}, '', `/librechat${destination}`);
    renderProviderLive();
    const options = mockRefreshMutate.mock.calls[0][1] as { onSuccess: (data: unknown) => void };
    act(() => options.onSuccess(authenticated));
    act(() => jest.advanceTimersByTime(100));
    expect(mockNavigate).toHaveBeenLastCalledWith(destination, { replace: true });
  });

  it('preserves the setup destination through refresh-enforced enrollment under a basename', () => {
    mockApiBaseUrl.mockReturnValue('/librechat');
    window.history.replaceState({}, '', `/librechat${destination}`);
    renderProviderLive();
    const options = mockRefreshMutate.mock.calls[0][1] as { onSuccess: (data: unknown) => void };
    act(() => options.onSuccess({ twoFASetupRequired: true, tempToken: 'enrollment' }));
    expect(sessionStorage.getItem(SESSION_KEY)).toBe(destination);
    expect(mockNavigate).toHaveBeenLastCalledWith('/login/2fa/setup', { replace: true });
  });
});

describe('AuthContextProvider: role request priority', () => {
  const mockUseGetRole = jest.requireMock('~/data-provider').useGetRole;
  let queryClient: QueryClient;
  let requests: string[];
  let resolveRoles: Map<string, (role: TRole) => void>;

  const roleData = (name: string): TRole => ({
    name,
    permissions: {
      ...roleDefaults[SystemRoles.USER].permissions,
      PROMPTS: { USE: true, CREATE: false, SHARE: false, SHARE_PUBLIC: false },
    },
  });

  function Discovery() {
    const { isAuthenticated } = useAuthContext();
    useQuery(
      ['auth-priority-discovery'],
      async () => {
        requests.push('discovery');
        return [];
      },
      { enabled: isAuthenticated },
    );
    return <TestConsumer />;
  }

  function renderPriorityProvider() {
    return render(
      <QueryClientProvider client={queryClient}>
        <RecoilRoot>
          <MemoryRouter>
            <AuthContextProvider authConfig={authConfig}>
              <Discovery />
            </AuthContextProvider>
          </MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>,
    );
  }

  function authenticate(role: string) {
    act(() => {
      capturedAuthContext?.completeAuthentication('auth-token', {
        id: 'priority-user',
        role,
      } as TUser);
    });
  }

  beforeEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
    sessionStorage.clear();
    capturedAuthContext = undefined;
    requests = [];
    resolveRoles = new Map();
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: 3, retryDelay: 0 }, mutations: { retry: false } },
      logger: { log: console.log, warn: console.warn, error: jest.fn() },
    });
    mockUseGetRole.mockImplementation(useRoleQuery);
    jest
      .mocked(dataService.getRole)
      .mockReset()
      .mockImplementation((name) => {
        requests.push(name);
        return new Promise<TRole>((resolve) => resolveRoles.set(name, resolve));
      });
  });

  afterEach(() => {
    queryClient.clear();
    mockUseGetRole.mockReturnValue({ data: null });
    sessionStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  it.each([
    ['USER', ['USER']],
    ['ADMIN', ['USER', 'ADMIN']],
    ['STAFF', ['USER', 'STAFF']],
  ])('starts %s permissions once before descendant discovery', async (role, expectedRoles) => {
    const { getByTestId } = renderPriorityProvider();
    authenticate(role);

    expect(requests).toEqual([...expectedRoles, 'discovery']);
    expect(dataService.getRole).toHaveBeenCalledTimes(expectedRoles.length);
    expect(JSON.parse(getByTestId('consumer').getAttribute('data-roles') ?? '{}')).toEqual({
      USER: null,
      ADMIN: null,
    });

    await act(async () => {
      for (const name of expectedRoles) {
        resolveRoles.get(name)?.(roleData(name));
      }
    });
    await waitFor(() => {
      expect(JSON.parse(getByTestId('consumer').getAttribute('data-roles') ?? '{}')).toEqual({
        USER: roleData('USER'),
        ADMIN: role === 'ADMIN' ? roleData('ADMIN') : null,
        ...(role === 'STAFF' ? { STAFF: roleData('STAFF') } : {}),
      });
    });
    expect(dataService.getRole).toHaveBeenCalledTimes(expectedRoles.length);
    expect(queryClient.getQueryData([QueryKeys.roles, '_'])).toBeUndefined();
  });

  it('does not fetch roles for an unauthenticated stored user or a user without a role', () => {
    const { unmount } = renderPriorityProvider();
    expect(requests).toEqual([]);
    unmount();

    render(
      <QueryClientProvider client={queryClient}>
        <RecoilRoot
          initializeState={({ set }) => set(store.user, { id: 'stored', role: 'ADMIN' } as TUser)}
        >
          <MemoryRouter>
            <AuthContextProvider authConfig={authConfig}>
              <Discovery />
            </AuthContextProvider>
          </MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>,
    );
    expect(requests).toEqual([]);
    authenticate('');
    expect(requests).toEqual(['discovery']);
    expect(dataService.getRole).not.toHaveBeenCalled();
  });

  it('keeps failures permissionless and preserves remount retry and invalidation', async () => {
    const failure = new Error('role unavailable');
    jest
      .mocked(dataService.getRole)
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(roleData('USER'));
    const { getByTestId, rerender } = renderPriorityProvider();
    authenticate('USER');

    await waitFor(() => {
      expect(queryClient.getQueryState([QueryKeys.roles, 'USER'])?.status).toBe('error');
    });
    expect(dataService.getRole).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryState([QueryKeys.roles, 'USER'])?.fetchFailureCount).toBe(1);
    expect(JSON.parse(getByTestId('consumer').getAttribute('data-roles') ?? '{}')).toEqual({
      USER: null,
      ADMIN: null,
    });

    function AnotherRoleObserver() {
      useRoleQuery('USER');
      return null;
    }
    rerender(
      <QueryClientProvider client={queryClient}>
        <AnotherRoleObserver />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(queryClient.getQueryState([QueryKeys.roles, 'USER'])?.status).toBe('success');
    });
    expect(dataService.getRole).toHaveBeenCalledTimes(2);
    await act(async () => {
      await queryClient.invalidateQueries([QueryKeys.roles, 'USER']);
    });
    expect(dataService.getRole).toHaveBeenCalledTimes(3);
    expect(queryClient.getQueryData([QueryKeys.roles, 'USER'])).toEqual(roleData('USER'));
  });
});

/** Makes every `localStorage` access throw, as a browser that blocks site data does. */
const blockStorage = (): { restore: () => void; deny: jest.Mock<never, []> } => {
  const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
  const deny = jest.fn((): never => {
    throw new Error('SecurityError');
  });
  const blocked: Storage = {
    get length(): number {
      return deny();
    },
    key: deny,
    getItem: deny,
    setItem: deny,
    removeItem: deny,
    clear: deny,
  };
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: blocked,
  });
  return {
    deny,
    restore: () => {
      if (descriptor) {
        Object.defineProperty(window, 'localStorage', descriptor);
      }
    },
  };
};

/** Makes every `localStorage` write throw while reads still work, as Safari's private mode and a
 * full quota do. */
const refuseStorageWrites = (): (() => void) => {
  const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
  const storage = window.localStorage;
  const readOnly: Storage = {
    get length() {
      return storage.length;
    },
    key: (index) => storage.key(index),
    getItem: (key) => storage.getItem(key),
    removeItem: (key) => storage.removeItem(key),
    clear: () => storage.clear(),
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
  };
  Object.defineProperty(window, 'localStorage', { configurable: true, get: () => readOnly });
  return () => {
    if (descriptor) {
      Object.defineProperty(window, 'localStorage', descriptor);
    }
  };
};

/** Sets the readable session hint cookie the server writes beside the session cookies. */
const setSessionHint = (hint: string | undefined) => {
  document.cookie =
    hint === undefined
      ? 'session_hint=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT'
      : `session_hint=${encodeURIComponent(hint)}; path=/`;
};

describe('AuthContextProvider: logout that did not reach the server', () => {
  let logoutRequest: jest.SpyInstance;
  /** Answers the logout request in flight, so no retry outlives its test. */
  let answerLogout: () => void;

  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    capturedAuthContext = undefined;
    window.history.replaceState({}, '', '/c/some-chat');
    answerLogout = () => undefined;
    logoutRequest = jest.spyOn(dataService, 'logout').mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          answerLogout = () => reject(new Error('Network Error'));
        }),
    );
  });

  afterEach(async () => {
    await act(async () => {
      answerLogout();
    });
    setSessionHint(undefined);
    logoutRequest.mockRestore();
    localStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  it('lets the share page interceptor see a pending logout', () => {
    const state = (
      window as Window & { __librechatAuthRecovery?: { logoutPending?: () => boolean } }
    ).__librechatAuthRecovery;

    expect(state?.logoutPending?.()).toBe(false);
    markLogoutPending();
    expect(state?.logoutPending?.()).toBe(true);
  });

  it('stays signed out without a silent refresh and retries the logout once', () => {
    markLogoutPending();
    const { getByTestId } = renderProviderLive();

    expect(mockRefreshMutate).not.toHaveBeenCalled();
    expect(logoutRequest).toHaveBeenCalledTimes(1);
    expect(getByTestId('consumer')).toHaveAttribute('data-auth-ready', 'true');
    expect(getByTestId('consumer')).toHaveAttribute('data-authenticated', 'false');
    expect(mockNavigate).toHaveBeenCalledWith(expect.stringMatching(/^\/login/));

    /** A change to the provider's state runs the session check again; the retry does not. */
    act(() => capturedAuthContext?.setError('com_auth_error_login'));

    expect(mockRefreshMutate).not.toHaveBeenCalled();
    expect(logoutRequest).toHaveBeenCalledTimes(1);
  });

  it('keeps the redirect_to of a login page it is already on', () => {
    window.history.replaceState({}, '', '/login?redirect_to=%2Fc%2Fabc123');
    markLogoutPending();

    const { getByTestId } = renderProviderLive();

    expect(mockRefreshMutate).not.toHaveBeenCalled();
    expect(getByTestId('consumer')).toHaveAttribute('data-auth-ready', 'true');
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?redirect_to=%2Fc%2Fabc123');
  });

  it.each([
    ['succeeds', () => Promise.resolve({ message: 'Logout successful' })],
    [
      'is answered 401 after the cookies are cleared',
      () => Promise.reject({ response: { status: 401 } }),
    ],
  ])('clears the mark when the retried logout %s', async (_label, answer) => {
    logoutRequest.mockImplementation(answer);
    markLogoutPending();

    renderProviderLive();

    await waitFor(() => expect(isLogoutPending()).toBe(false));
  });

  it('drops the mark and refreshes without a retry when a later sign-in set a new hint', () => {
    setSessionHint('1900000000000~:user-1');
    markLogoutPending();
    setSessionHint('1900000000001~:user-2');

    renderProviderLive();

    expect(logoutRequest).not.toHaveBeenCalled();
    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
    expect(isLogoutPending()).toBe(false);
  });

  it('retries the logout while the browser holds the same hint', () => {
    setSessionHint('1900000000000~:user-1');
    markLogoutPending();

    renderProviderLive();

    expect(mockRefreshMutate).not.toHaveBeenCalled();
    expect(logoutRequest).toHaveBeenCalledTimes(1);
  });

  it('keeps the mark when a 401 leaves the hint in place, as a server without the clear does', async () => {
    setSessionHint('1900000000000~:user-1');
    logoutRequest.mockRejectedValue({ response: { status: 401 } });
    markLogoutPending();

    renderProviderLive();
    await act(async () => {
      await Promise.resolve();
    });

    expect(logoutRequest).toHaveBeenCalledTimes(1);
    expect(isLogoutPending()).toBe(true);
  });

  it('clears the mark when the 401 response cleared the hint', async () => {
    setSessionHint('1900000000000~:user-1');
    logoutRequest.mockImplementation(() => {
      setSessionHint(undefined);
      return Promise.reject({ response: { status: 401 } });
    });
    markLogoutPending();

    renderProviderLive();

    await waitFor(() => expect(isLogoutPending()).toBe(false));
  });

  it('refreshes as before when storage is blocked', () => {
    markLogoutPending();
    const { restore, deny } = blockStorage();
    try {
      renderProviderLive();

      expect(deny).toHaveBeenCalled();
      expect(logoutRequest).not.toHaveBeenCalled();
      expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it('keeps the mark when the retried logout cannot reach the server', async () => {
    logoutRequest.mockRejectedValue(new Error('Network Error'));
    markLogoutPending();

    renderProviderLive();
    await act(async () => {
      await Promise.resolve();
    });

    expect(logoutRequest).toHaveBeenCalledTimes(1);
    expect(isLogoutPending()).toBe(true);
  });

  it('keeps the mark when a password login is only submitted', () => {
    renderProvider();
    markLogoutPending();

    act(() => {
      void capturedAuthContext?.login({ email: 'user@example.com', password: 'secret' });
    });

    expect(mockLoginMutate).toHaveBeenCalledTimes(1);
    expect(isLogoutPending()).toBe(true);
  });

  it('keeps the mark when a login fails', () => {
    renderProvider();
    markLogoutPending();

    act(() => {
      mockCapturedLoginOptions.onError({ response: { status: 401 } });
    });

    expect(isLogoutPending()).toBe(true);
  });

  it.each([
    ['a two-factor code', { twoFAPending: true, tempToken: 'challenge' }],
    ['two-factor enrollment', { twoFASetupRequired: true, tempToken: 'setup' }],
  ])('keeps the mark when a login still needs %s', (_label, response) => {
    renderProvider();
    markLogoutPending();

    act(() => {
      mockCapturedLoginOptions.onSuccess(response);
    });

    expect(isLogoutPending()).toBe(true);
  });

  it('sends a login only after the logout retry in flight has answered', async () => {
    markLogoutPending();
    renderProviderLive();
    expect(logoutRequest).toHaveBeenCalledTimes(1);

    act(() => {
      void capturedAuthContext?.login({ email: 'user@example.com', password: 'secret' });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockLoginMutate).not.toHaveBeenCalled();

    await act(async () => {
      answerLogout();
    });
    expect(mockLoginMutate).toHaveBeenCalledTimes(1);
  });

  it('sends a login when the logout retry has not answered in time', async () => {
    markLogoutPending();
    renderProviderLive();
    jest.useFakeTimers();
    try {
      act(() => {
        void capturedAuthContext?.login({ email: 'user@example.com', password: 'secret' });
      });
      await act(async () => {
        jest.advanceTimersByTime(DEFAULT_CLIENT_LIMITS.logoutRetryMs - 1);
      });
      expect(mockLoginMutate).not.toHaveBeenCalled();

      await act(async () => {
        jest.advanceTimersByTime(1);
      });
      expect(mockLoginMutate).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('aborts the logout retry when the login stops waiting, so a late answer changes nothing', async () => {
    let signal: AbortSignal | undefined;
    let answer: () => void = () => undefined;
    logoutRequest.mockImplementation(
      (options?: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          signal = options?.signal;
          answer = () => resolve({ message: 'Logout successful' });
        }),
    );
    markLogoutPending();
    renderProviderLive();
    jest.useFakeTimers();
    try {
      act(() => {
        void capturedAuthContext?.login({ email: 'user@example.com', password: 'secret' });
      });
      await act(async () => {
        jest.advanceTimersByTime(DEFAULT_CLIENT_LIMITS.logoutRetryMs);
      });
    } finally {
      jest.useRealTimers();
    }
    expect(signal?.aborted).toBe(true);
    expect(mockLoginMutate).toHaveBeenCalledTimes(1);

    await act(async () => {
      answer();
    });
    expect(isLogoutPending()).toBe(true);
  });

  it('clears the mark when a login succeeds', () => {
    renderProvider();
    markLogoutPending();

    act(() => {
      mockCapturedLoginOptions.onSuccess({ token: 'token', user: { id: 'user-1' } });
    });

    expect(isLogoutPending()).toBe(false);
  });

  it('clears the mark when a two-factor sign-in completes', () => {
    renderProvider();
    markLogoutPending();

    act(() => {
      capturedAuthContext?.completeAuthentication('token', { id: 'user-1' } as TUser);
    });

    expect(isLogoutPending()).toBe(false);
  });
});

describe('AuthContextProvider — session check unavailable', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockApiBaseUrl.mockReturnValue('');
  });

  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  it('shows Retry and does not redirect when the refresh check returns 503', () => {
    renderProviderLive();
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onError: (error: unknown) => void },
    ];

    act(() =>
      refreshOptions.onError({
        response: { status: 503, data: { code: 'AUTH_SESSION_CHECK_UNAVAILABLE' } },
      }),
    );

    expect(mockNavigate).not.toHaveBeenCalled();
    expect(screen.queryByTestId('consumer')).not.toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Couldn’t check your session' }),
    ).toBeInTheDocument();
  });

  it.each([
    ['a network error', new Error('network error')],
    ['a 500', { response: { status: 500, data: {} } }],
    ['a 502', { response: { status: 502, data: {} } }],
    ['a 503 without the unavailable code', { response: { status: 503, data: {} } }],
    ['a 429', { response: { status: 429, data: {} } }],
  ])('shows Retry and does not redirect when the refresh check fails with %s', (_label, error) => {
    renderProviderLive();
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onError: (error: unknown) => void },
    ];

    act(() => refreshOptions.onError(error));

    expect(mockNavigate).not.toHaveBeenCalled();
    expect(
      screen.getByRole('heading', { name: 'Couldn’t check your session' }),
    ).toBeInTheDocument();
  });

  it('shows Retry and keeps session state when the interceptor marks a refresh 401 unavailable', () => {
    const generation = request.getAuthGeneration();
    renderProviderLive();
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onError: (error: unknown) => void },
    ];

    act(() =>
      refreshOptions.onError({
        response: { status: 401, data: {} },
        __authSessionUnavailable: true,
      }),
    );

    expect(mockNavigate).not.toHaveBeenCalled();
    expect(request.getAuthGeneration()).toBe(generation);
    expect(
      screen.getByRole('heading', { name: 'Couldn’t check your session' }),
    ).toBeInTheDocument();
  });

  it('marks auth ready on a public route when the session check is unavailable', () => {
    window.history.replaceState({}, '', '/login');
    renderProviderLive();

    act(() => {
      (mockRefreshMutate.mock.calls[0][1] as { onError: (error: unknown) => void }).onError({
        response: { status: 503, data: { code: 'AUTH_SESSION_CHECK_UNAVAILABLE' } },
      });
    });

    expect(screen.getByTestId('consumer')).toHaveAttribute('data-auth-ready', 'true');
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('still redirects to login for a confirmed denial', () => {
    renderProviderLive();
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onError: (error: unknown) => void },
    ];

    act(() =>
      refreshOptions.onError({ response: { status: 401, data: { code: 'OPENID_SESSION_ENDED' } } }),
    );

    expect(mockNavigate).toHaveBeenCalledWith('/login');
    expect(
      screen.queryByRole('heading', { name: 'Couldn’t check your session' }),
    ).not.toBeInTheDocument();
  });

  it('restores authenticated content after a successful retry', () => {
    jest.useFakeTimers();
    renderProviderLive();

    act(() => {
      (mockRefreshMutate.mock.calls[0][1] as { onError: (error: unknown) => void }).onError({
        response: { status: 503, data: { code: 'AUTH_SESSION_CHECK_UNAVAILABLE' } },
      });
    });
    expect(
      screen.getByRole('heading', { name: 'Couldn’t check your session' }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mockRefreshMutate).toHaveBeenCalledTimes(2);

    act(() => {
      (mockRefreshMutate.mock.calls[1][1] as { onSuccess: (data: unknown) => void }).onSuccess({
        user: { id: 'user-1', role: 'USER' },
        token: 'new-token',
      });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(
      screen.queryByRole('heading', { name: 'Couldn’t check your session' }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId('consumer')).toHaveAttribute('data-authenticated', 'true');
    jest.useRealTimers();
  });

  it('does not let an auth guard redirect to login while a successful retry signs in', () => {
    jest.useFakeTimers();
    window.history.replaceState({}, '', '/c/convo-1');
    /** Redirects as soon as auth is ready and signed out, as ResponseReviewRoute does. */
    function Guard() {
      const { isAuthReady, isAuthenticated } = useAuthContext();
      if (!isAuthReady) {
        return null;
      }
      if (!isAuthenticated) {
        return <Navigate to="/login" replace />;
      }
      return <div data-testid="protected" />;
    }
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <RecoilRoot>
          <MemoryRouter initialEntries={['/c/convo-1']}>
            <Routes>
              <Route path="/login" element={<div data-testid="login-page" />} />
              <Route
                path="*"
                element={
                  <AuthContextProvider authConfig={{ loginRedirect: '/login' }}>
                    <Guard />
                  </AuthContextProvider>
                }
              />
            </Routes>
          </MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>,
    );

    act(() => {
      (mockRefreshMutate.mock.calls[0][1] as { onError: (error: unknown) => void }).onError({
        response: { status: 503, data: { code: 'AUTH_SESSION_CHECK_UNAVAILABLE' } },
      });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    act(() => {
      (mockRefreshMutate.mock.calls[1][1] as { onSuccess: (data: unknown) => void }).onSuccess({
        user: { id: 'user-1', role: 'USER' },
        token: 'new-token',
      });
    });

    expect(screen.queryByTestId('login-page')).not.toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Couldn’t check your session' }),
    ).toBeInTheDocument();

    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(screen.queryByTestId('login-page')).not.toBeInTheDocument();
    expect(screen.getByTestId('protected')).toBeInTheDocument();
    jest.useRealTimers();
  });
});

describe('AuthContextProvider — sign in again from Retry', () => {
  let logoutRequest: jest.SpyInstance;
  /** Answers the logout request in flight, so no request outlives its test. */
  let answerLogout: () => void;

  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    mockApiBaseUrl.mockReturnValue('');
    answerLogout = () => undefined;
    logoutRequest = jest.spyOn(dataService, 'logout').mockImplementation(
      () =>
        new Promise((resolve) => {
          answerLogout = () => resolve({ message: 'Logout successful' });
        }),
    );
  });

  afterEach(async () => {
    await act(async () => {
      answerLogout();
    });
    setSessionHint(undefined);
    logoutRequest.mockRestore();
    localStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  const showRetry = () => {
    const rendered = renderProviderLive();
    act(() => {
      (mockRefreshMutate.mock.calls[0][1] as { onError: (error: unknown) => void }).onError({
        response: { status: 503, data: { code: 'AUTH_SESSION_CHECK_UNAVAILABLE' } },
      });
    });
    mockNavigate.mockClear();
    return rendered;
  };

  /** Unmounts the provider and mounts a new one, as a reload of the page does. */
  const reload = (rendered: ReturnType<typeof renderProviderLive>) => {
    rendered.unmount();
    mockRefreshMutate.mockClear();
    logoutRequest.mockClear();
    return renderProviderLive();
  };

  const settle = () =>
    act(async () => {
      await Promise.resolve();
    });

  it('sends a logout, opens the login page and leaves Retry', () => {
    window.history.replaceState({}, '', '/c/convo-1');
    showRetry();
    const generationBefore = request.getAuthGeneration();

    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));

    expect(logoutRequest).toHaveBeenCalledTimes(1);
    expect(logoutRequest).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/login?redirect_to=%2Fc%2Fconvo-1');
    expect(requiresManualSignIn()).toBe(false);
    expect(request.getAuthGeneration()).toBe(generationBefore + 1);
    expect(
      screen.queryByRole('heading', { name: 'Couldn’t check your session' }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId('consumer')).toHaveAttribute('data-authenticated', 'false');
  });

  it('does not sign in when Sign in again follows a successful Retry before the sign-in runs', () => {
    jest.useFakeTimers();
    const mockSetTokenHeader = jest.requireMock('librechat-data-provider').setTokenHeader;
    window.history.replaceState({}, '', '/c/convo-1');
    showRetry();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    act(() => {
      (mockRefreshMutate.mock.calls[1][1] as { onSuccess: (data: unknown) => void }).onSuccess({
        user: { id: 'user-1', role: 'USER' },
        token: 'new-token',
      });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(screen.getByTestId('consumer')).toHaveAttribute('data-authenticated', 'false');
    expect(mockSetTokenHeader).not.toHaveBeenCalledWith('new-token');
    expect(mockNavigate).toHaveBeenLastCalledWith('/login?redirect_to=%2Fc%2Fconvo-1');
    jest.useRealTimers();
  });

  it('clears the axios bearer that another provider left on the shared defaults', () => {
    const mockSetTokenHeader = jest.requireMock('librechat-data-provider').setTokenHeader;
    showRetry();
    mockSetTokenHeader.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));

    expect(mockSetTokenHeader).toHaveBeenCalledWith(undefined);
  });

  it('does not refresh the previous session again after Sign in again', () => {
    showRetry();

    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    // Any change that re-runs the auth effect without a token would start a silent refresh.
    act(() => capturedAuthContext?.setError('rerun'));

    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
    expect(logoutRequest).toHaveBeenCalledTimes(1);
  });

  it('keeps the browser signed out after a reload when the logout gets no response', async () => {
    logoutRequest.mockRejectedValue(new Error('Network Error'));
    const rendered = showRetry();

    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    await settle();

    expect(isLogoutPending()).toBe(true);

    reload(rendered);

    expect(mockRefreshMutate).not.toHaveBeenCalled();
    expect(logoutRequest).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('consumer')).toHaveAttribute('data-authenticated', 'false');
  });

  it.each([
    ['succeeds', () => Promise.resolve({ message: 'Logout successful' })],
    [
      'is answered 401 after the cookies are cleared',
      () => {
        setSessionHint(undefined);
        return Promise.reject({ response: { status: 401 } });
      },
    ],
  ])('refreshes after a reload when the logout %s', async (_label, answer) => {
    setSessionHint('1900000000000~:user-1');
    logoutRequest.mockImplementation(answer);
    const rendered = showRetry();

    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    await waitFor(() => expect(isLogoutPending()).toBe(false));

    reload(rendered);

    expect(logoutRequest).not.toHaveBeenCalled();
    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
  });

  it('refreshes normally once a later sign-in set a new session hint', async () => {
    setSessionHint('1900000000000~:user-1');
    logoutRequest.mockRejectedValue(new Error('Network Error'));
    const rendered = showRetry();

    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    await settle();
    expect(isLogoutPending()).toBe(true);

    setSessionHint('1900000000001~:user-2');
    reload(rendered);

    expect(logoutRequest).not.toHaveBeenCalled();
    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
    expect(isLogoutPending()).toBe(false);
  });

  it('keeps silent refresh stopped while the new login waits for its second factor', () => {
    showRetry();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));

    act(() => {
      mockCapturedLoginOptions.onSuccess({ twoFAPending: true, tempToken: 'temp-token' });
    });
    act(() => capturedAuthContext?.setError('rerun'));

    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
    expect(isLogoutPending()).toBe(true);
  });

  it('keeps silent refresh stopped where storage refuses writes, until a login completes', () => {
    jest.useFakeTimers();
    const restore = refuseStorageWrites();
    try {
      showRetry();
      fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
      act(() => capturedAuthContext?.setError('rerun'));
      act(() => {
        jest.advanceTimersByTime(100);
      });

      expect(isLogoutPending()).toBe(false);
      expect(mockRefreshMutate).toHaveBeenCalledTimes(1);

      act(() => {
        mockCapturedLoginOptions.onSuccess({ token: 'new-token', user: { id: 'user-2' } });
      });
      act(() => capturedAuthContext?.setError('rerun after login'));
      act(() => {
        jest.advanceTimersByTime(100);
      });

      expect(mockRefreshMutate.mock.calls.length).toBeGreaterThan(1);
    } finally {
      restore();
      jest.useRealTimers();
    }
  });

  it('sends a login only after the logout has answered', async () => {
    showRetry();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));

    act(() => {
      void capturedAuthContext?.login({ email: 'user@example.com', password: 'secret' });
    });
    await settle();
    expect(mockLoginMutate).not.toHaveBeenCalled();

    await act(async () => {
      answerLogout();
    });
    expect(mockLoginMutate).toHaveBeenCalledTimes(1);
  });

  it('refreshes silently again once a login completes after Sign in again', async () => {
    showRetry();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    await act(async () => answerLogout());

    act(() => {
      mockCapturedLoginOptions.onSuccess({ token: 'new-token', user: { id: 'user-2' } });
    });
    await waitFor(() => expect(capturedAuthContext?.isAuthenticated).toBe(true));
    mockRefreshMutate.mockClear();

    dispatchHandoff(true);

    expect(mockRefreshMutate).toHaveBeenCalled();
  });

  it('ignores a retry that settles after the user chose to sign in again', () => {
    jest.useFakeTimers();
    showRetry();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));

    act(() => {
      (mockRefreshMutate.mock.calls[1][1] as { onSuccess: (data: unknown) => void }).onSuccess({
        user: { id: 'user-1', role: 'USER' },
        token: 'late-token',
      });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(screen.getByTestId('consumer')).toHaveAttribute('data-authenticated', 'false');
    jest.useRealTimers();
  });
});

describe('AuthContextProvider — userQuery session check unavailable', () => {
  const mockUseGetUserQuery = jest.requireMock('~/data-provider').useGetUserQuery;

  beforeEach(() => {
    jest.clearAllMocks();
    mockApiBaseUrl.mockReturnValue('');
  });

  afterEach(() => {
    mockUseGetUserQuery.mockReset();
    mockUseGetUserQuery.mockReturnValue({ data: undefined, isError: false, error: null });
    window.history.replaceState({}, '', '/');
  });

  const failUserQueryWhenEnabled = (error: unknown) =>
    mockUseGetUserQuery.mockImplementation((options?: { enabled?: boolean }) =>
      options?.enabled === true
        ? { data: undefined, isError: true, error }
        : { data: undefined, isError: false, error: null },
    );

  const signIn = () => {
    act(() => {
      (mockRefreshMutate.mock.calls[0][1] as { onSuccess: (data: unknown) => void }).onSuccess({
        user: { id: 'user-1', role: 'USER' },
        token: 'session-token',
      });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });
  };

  const loginNavigations = () =>
    mockNavigate.mock.calls.filter(([to]) => typeof to === 'string' && to.startsWith('/login'));

  it('keeps the signed-in session when the user query fails because the session check is unavailable', () => {
    jest.useFakeTimers();
    failUserQueryWhenEnabled({ response: { status: 401 }, __authSessionUnavailable: true });

    renderProviderLive();
    signIn();

    expect(loginNavigations()).toHaveLength(0);
    expect(screen.getByTestId('consumer')).toHaveAttribute('data-authenticated', 'true');
    expect(
      screen.queryByRole('heading', { name: 'Couldn’t check your session' }),
    ).not.toBeInTheDocument();
    jest.useRealTimers();
  });

  it('ends the session and redirects when the user query fails with a plain error, same as today', () => {
    jest.useFakeTimers();
    failUserQueryWhenEnabled(new Error('401'));

    renderProviderLive();
    signIn();

    expect(mockNavigate).toHaveBeenCalledWith('/login', { replace: true });
    expect(
      screen.queryByRole('heading', { name: 'Couldn’t check your session' }),
    ).not.toBeInTheDocument();
    jest.useRealTimers();
  });
});

describe('AuthContextProvider — session-unavailable reset', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockApiBaseUrl.mockReturnValue('');
  });

  afterEach(() => {
    jest.useRealTimers();
    window.history.replaceState({}, '', '/');
  });

  const retryHeading = () => screen.queryByRole('heading', { name: 'Couldn’t check your session' });

  const showRetry = () => {
    renderProviderLive();
    act(() => {
      (mockRefreshMutate.mock.calls[0][1] as { onError: (error: unknown) => void }).onError({
        response: { status: 503, data: { code: 'AUTH_SESSION_CHECK_UNAVAILABLE' } },
      });
    });
    expect(retryHeading()).toBeInTheDocument();
  };

  it('leaves Retry on login success', () => {
    jest.useFakeTimers();
    showRetry();

    act(() => {
      mockCapturedLoginOptions.onSuccess({ token: 'new-token', user: { id: 'user-1' } });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(retryHeading()).not.toBeInTheDocument();
    expect(screen.getByTestId('consumer')).toHaveAttribute('data-authenticated', 'true');
  });

  it('leaves Retry on completeAuthentication', () => {
    showRetry();

    act(() => {
      capturedAuthContext?.completeAuthentication('auth-token', { id: 'user-1' } as never);
    });

    expect(retryHeading()).not.toBeInTheDocument();
    expect(screen.getByTestId('consumer')).toHaveAttribute('data-authenticated', 'true');
  });

  it('leaves Retry at the logout session boundary', async () => {
    showRetry();

    await logout();

    expect(retryHeading()).not.toBeInTheDocument();
    expect(screen.getByTestId('consumer')).toHaveAttribute('data-authenticated', 'false');
  });

  it('keeps Retry in one provider from showing in another', () => {
    showRetry();

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <RecoilRoot>
          <MemoryRouter>
            <AuthContextProvider authConfig={{ loginRedirect: '/login' }}>
              <div data-testid="second-provider" />
            </AuthContextProvider>
          </MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>,
    );

    expect(screen.getAllByRole('heading', { name: 'Couldn’t check your session' })).toHaveLength(1);
    expect(screen.getByTestId('second-provider')).toBeInTheDocument();
  });
});

describe('AuthContextProvider — stale auth generation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    request.clearAuthSessionIdentity();
    clearLogoutPending();
    mockApiBaseUrl.mockReturnValue('');
    capturedAuthContext = undefined;
  });

  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  it('ignores a refresh success from before a sign-in that has since completed', () => {
    jest.useFakeTimers();
    renderProviderLive();
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      capturedAuthContext?.completeAuthentication('new-token', {
        id: 'new-user',
        role: 'USER',
      } as never);
    });

    act(() => {
      refreshOptions.onSuccess({ user: { id: 'stale-user', role: 'USER' }, token: 'stale-token' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(capturedAuthContext?.token).toBe('new-token');
    expect(capturedAuthContext?.user?.id).toBe('new-user');
    jest.useRealTimers();
  });

  it('ignores a refresh failure from before a logout that has since completed', async () => {
    renderProviderLive();
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onError: (error: unknown) => void },
    ];

    await logout();

    act(() => {
      refreshOptions.onError({ response: { status: 503 } });
    });

    expect(
      screen.queryByRole('heading', { name: 'Couldn’t check your session' }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId('consumer')).toBeInTheDocument();
  });
});

describe('AuthContextProvider: unified session clearing and account switch handling', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    request.clearAuthSessionIdentity();
    clearLogoutPending();
    mockApiBaseUrl.mockReturnValue('');
    capturedAuthContext = undefined;
  });

  it('removes cached queries when sign-out fails on the server', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    queryClient.setQueryData([QueryKeys.messages, 'new'], [{ text: 'unsent turn' }]);
    queryClient.setQueryData([QueryKeys.allConversations], { pages: [{ conversations: [] }] });

    render(
      <QueryClientProvider client={queryClient}>
        <RecoilRoot>
          <MemoryRouter>
            <AuthContextProvider authConfig={authConfig}>
              <TestConsumer />
            </AuthContextProvider>
          </MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>,
    );

    await logout(new Error('Network error'));

    expect(queryClient.getQueryData([QueryKeys.messages, 'new'])).toBeUndefined();
    expect(queryClient.getQueryData([QueryKeys.allConversations])).toBeUndefined();
  });

  it('clears cached queries before completeAuthentication opens the new session', () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    queryClient.setQueryData([QueryKeys.messages, 'new'], [{ text: 'previous turn' }]);

    render(
      <QueryClientProvider client={queryClient}>
        <RecoilRoot>
          <MemoryRouter>
            <AuthContextProvider authConfig={authConfig}>
              <TestConsumer />
            </AuthContextProvider>
          </MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>,
    );

    act(() => {
      capturedAuthContext?.completeAuthentication('next-token', {
        id: 'user-2',
        role: 'USER',
      } as TUser);
    });

    expect(queryClient.getQueryData([QueryKeys.messages, 'new'])).toBeUndefined();
    expect(capturedAuthContext?.isAuthenticated).toBe(true);
    expect(capturedAuthContext?.user?.id).toBe('user-2');
  });

  it('clears tab state on authSessionMismatch without logging out or wiping another account storage', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    queryClient.setQueryData([QueryKeys.messages, 'convo-a'], [{ text: 'account A message' }]);

    render(
      <QueryClientProvider client={queryClient}>
        <RecoilRoot>
          <MemoryRouter>
            <AuthContextProvider authConfig={{ loginRedirect: '/login' }}>
              <TestConsumer />
            </AuthContextProvider>
          </MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>,
    );

    act(() => {
      capturedAuthContext?.completeAuthentication('alice-token', {
        id: 'alice-id',
        role: 'USER',
      } as TUser);
    });

    // Simulate another tab having signed in as Bob and writing Bob's draft to shared storage.
    localStorage.setItem('librechat-storage-owner', 'bob-id');
    localStorage.setItem(`${LocalStorageKeys.TEXT_DRAFT}new`, JSON.stringify('bob draft'));
    mockRefreshMutate.mockClear();

    const logoutRequest = jest.fn();
    axios.defaults.adapter = logoutRequest;
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('authSessionMismatch', {
          cancelable: true,
          detail: { userId: 'bob-id', tenantId: null },
        }),
      );
    });

    expect(queryClient.getQueryData([QueryKeys.messages, 'convo-a'])).toBeUndefined();
    expect(capturedAuthContext?.isAuthenticated).toBe(false);
    expect(capturedAuthContext?.user).toBeUndefined();
    expect(logoutRequest).not.toHaveBeenCalled();
    expect(mockRefreshMutate).not.toHaveBeenCalled();
    expect(localStorage.getItem(`${LocalStorageKeys.TEXT_DRAFT}new`)).toBe(
      JSON.stringify('bob draft'),
    );
  });

  it('clears shared storage on authSessionMismatch when the departing account still owns it', () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <RecoilRoot>
          <MemoryRouter>
            <AuthContextProvider authConfig={authConfig}>
              <TestConsumer />
            </AuthContextProvider>
          </MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>,
    );

    act(() => {
      capturedAuthContext?.completeAuthentication('alice-token', {
        id: 'alice-id',
        role: 'USER',
      } as TUser);
    });

    localStorage.setItem(`${LocalStorageKeys.TEXT_DRAFT}new`, JSON.stringify('alice draft'));

    act(() => {
      window.dispatchEvent(
        new CustomEvent('authSessionMismatch', {
          cancelable: true,
          detail: { userId: 'bob-id', tenantId: null },
        }),
      );
    });

    expect(localStorage.getItem(`${LocalStorageKeys.TEXT_DRAFT}new`)).toBeNull();
  });

  it('preserves saved account choices while clearing drafts on a signed-out load and same-account re-auth', () => {
    localStorage.setItem('librechat-storage-owner', 'alice-id');
    localStorage.setItem(LocalStorageKeys.LAST_MODEL, JSON.stringify({ openAI: 'gpt-4o' }));
    localStorage.setItem(
      `${LocalStorageKeys.LAST_CONVO_SETUP}_0`,
      JSON.stringify({ endpoint: 'openAI', model: 'gpt-4o' }),
    );
    localStorage.setItem(`${LocalStorageKeys.TEXT_DRAFT}new`, JSON.stringify('stale draft'));

    renderProviderLive();

    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onError: (error: unknown) => void },
    ];
    act(() => {
      refreshOptions.onError({ response: { status: 401 } });
    });

    // Drafts are cleared, while saved choices stay available for the returning account.
    expect(localStorage.getItem(`${LocalStorageKeys.TEXT_DRAFT}new`)).toBeNull();
    expect(localStorage.getItem(LocalStorageKeys.LAST_MODEL)).toBe(
      JSON.stringify({ openAI: 'gpt-4o' }),
    );
    expect(localStorage.getItem(`${LocalStorageKeys.LAST_CONVO_SETUP}_0`)).toBe(
      JSON.stringify({ endpoint: 'openAI', model: 'gpt-4o' }),
    );

    // Same account signing back in via completeAuthentication keeps its saved choices.
    act(() => {
      capturedAuthContext?.completeAuthentication('alice-token-2', {
        id: 'alice-id',
        role: 'USER',
      } as TUser);
    });
    expect(localStorage.getItem(LocalStorageKeys.LAST_MODEL)).toBe(
      JSON.stringify({ openAI: 'gpt-4o' }),
    );

    // Different account signing in via completeAuthentication clears the previous owner's choices.
    act(() => {
      capturedAuthContext?.completeAuthentication('bob-token', {
        id: 'bob-id',
        role: 'USER',
      } as TUser);
    });
    expect(localStorage.getItem(LocalStorageKeys.LAST_MODEL)).toBeNull();
    expect(localStorage.getItem(`${LocalStorageKeys.LAST_CONVO_SETUP}_0`)).toBeNull();
  });

  it('rejects a silent refresh on mount when another account answers for an already-known tab identity', () => {
    request.setAuthSessionIdentity({ id: 'alice-id' });
    const mismatchEvents: Array<CustomEvent<{ userId: string }>> = [];
    const listener = (event: Event) => {
      event.preventDefault();
      mismatchEvents.push(event as CustomEvent<{ userId: string }>);
    };
    window.addEventListener('authSessionMismatch', listener);

    try {
      renderProviderLive();

      const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
        unknown,
        { onSuccess: (data: unknown) => void },
      ];
      act(() => {
        refreshOptions.onSuccess({
          token: 'bob-token',
          user: { id: 'bob-id', role: 'USER' },
        });
      });

      expect(mismatchEvents).toHaveLength(1);
      expect(mismatchEvents[0].detail.userId).toBe('bob-id');
      expect(capturedAuthContext?.isAuthenticated).toBe(false);
    } finally {
      window.removeEventListener('authSessionMismatch', listener);
      request.clearAuthSessionIdentity();
    }
  });

  it('resets React auth state when userQuery fails so redirecting to /login does not bounce back', () => {
    const mockUseGetUserQuery = jest.requireMock('~/data-provider').useGetUserQuery as jest.Mock;
    mockUseGetUserQuery.mockReturnValue({ data: undefined, isError: false, error: null });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const tree = () => (
      <QueryClientProvider client={queryClient}>
        <RecoilRoot>
          <MemoryRouter>
            <AuthContextProvider authConfig={authConfig}>
              <TestConsumer />
            </AuthContextProvider>
          </MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>
    );

    const { rerender } = render(tree());

    act(() => {
      capturedAuthContext?.completeAuthentication('alice-token', {
        id: 'alice-id',
        role: 'USER',
      } as TUser);
    });
    expect(capturedAuthContext?.isAuthenticated).toBe(true);
    expect(capturedAuthContext?.user?.id).toBe('alice-id');

    mockUseGetUserQuery.mockReturnValue({
      data: undefined,
      isError: true,
      error: new Error('Request failed with status code 500'),
    });
    try {
      mockRefreshMutate.mockClear();
      rerender(tree());

      expect(capturedAuthContext?.isAuthenticated).toBe(false);
      expect(capturedAuthContext?.user).toBeUndefined();
      expect(capturedAuthContext?.token).toBeUndefined();
      expect(mockRefreshMutate).not.toHaveBeenCalled();
      expect(mockNavigate).toHaveBeenCalledWith(expect.stringContaining('/login'), {
        replace: true,
      });
    } finally {
      mockUseGetUserQuery.mockReturnValue({ data: undefined, isError: false, error: null });
    }
  });

  it('signs out the departing tab without ending the other account’s session or clearing its storage', async () => {
    render(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
          })
        }
      >
        <RecoilRoot>
          <MemoryRouter>
            <AuthContextProvider authConfig={authConfig}>
              <TestConsumer />
            </AuthContextProvider>
          </MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>,
    );

    act(() => {
      capturedAuthContext?.completeAuthentication('alice-token', {
        id: 'alice-id',
        role: 'USER',
      } as TUser);
    });

    // Tab 2 signs in as Bob and writes Bob's draft and model.
    localStorage.setItem('librechat-storage-owner', 'bob-id');
    localStorage.setItem(`${LocalStorageKeys.TEXT_DRAFT}new`, JSON.stringify('bob draft'));
    localStorage.setItem(LocalStorageKeys.LAST_MODEL, JSON.stringify({ openAI: 'gpt-bob' }));

    const logoutRequest = jest.fn();
    axios.defaults.adapter = logoutRequest;
    await act(async () => capturedAuthContext?.logout());

    expect(capturedAuthContext?.isAuthenticated).toBe(false);
    expect(logoutRequest).not.toHaveBeenCalled();
    expect(isLogoutPending()).toBe(false);

    expect(localStorage.getItem(`${LocalStorageKeys.TEXT_DRAFT}new`)).toBe(
      JSON.stringify('bob draft'),
    );
    expect(localStorage.getItem(LocalStorageKeys.LAST_MODEL)).toBe(
      JSON.stringify({ openAI: 'gpt-bob' }),
    );
  });
});

describe('AuthContextProvider: sign-in after a write outlived its session', () => {
  const account = { id: 'bob-id', role: 'USER' } as TUser;

  beforeEach(() => {
    jest.clearAllMocks();
    window.history.replaceState({}, '', '/login');
    request.clearAuthSessionIdentity();
  });

  afterEach(() => {
    request.clearAuthSessionIdentity();
    window.history.replaceState({}, '', '/');
  });

  it.each([
    [
      'a password',
      'still in flight',
      () => mockCapturedLoginOptions.onSuccess({ token: 't', user: account }),
    ],
    [
      'a second factor',
      'still in flight',
      () => capturedAuthContext?.completeAuthentication('t', account),
    ],
    [
      'a password',
      'already answered',
      () => mockCapturedLoginOptions.onSuccess({ token: 't', user: account }),
    ],
  ])('signs in with %s when a write was %s', async (_factor, write, signIn) => {
    const replaceSpy = jest.spyOn(window.location, 'replace').mockImplementation(() => {});
    const { queryClient } = renderProvider();
    const pending = write === 'still in flight';
    await act(async () => {
      void queryClient
        .getMutationCache()
        .build(queryClient, {
          mutationFn: () => (pending ? new Promise(() => {}) : Promise.resolve('saved')),
        })
        .execute();
    });
    request.setAuthSessionIdentity({ id: 'alice-id' });
    await logout();
    mockNavigate.mockClear();

    act(() => signIn());

    /** A fresh page drops the write; otherwise the app moves on in place. */
    await waitFor(() =>
      pending
        ? expect(replaceSpy).toHaveBeenCalledWith('/c/new')
        : expect(mockNavigate).toHaveBeenCalledWith('/c/new', { replace: true }),
    );
    if (!pending) {
      expect(replaceSpy).not.toHaveBeenCalled();
    }
    replaceSpy.mockRestore();
  });

  it('loads a fresh page when a silent refresh signs in after a write outlived its session', async () => {
    const replaceSpy = jest.spyOn(window.location, 'replace').mockImplementation(() => {});
    window.history.replaceState({}, '', '/c/new');
    const answerRefresh = (user: TUser) =>
      act(async () => mockRefreshMutate.mock.lastCall?.[1].onSuccess({ token: 't', user }));
    const { queryClient, unmount } = renderProviderLive();
    await answerRefresh({ id: 'alice-id', role: 'USER' } as TUser);
    await waitFor(() => expect(screen.getByTestId('consumer').dataset.authenticated).toBe('true'));
    await act(async () => {
      void queryClient
        .getMutationCache()
        .build(queryClient, { mutationFn: () => new Promise(() => {}) })
        .execute();
    });

    mockRefreshMutate.mockClear();
    await logout();
    unmount();
    // A provider on the next route shares the page's outstanding writes.
    renderProviderLive(queryClient);
    expect(mockRefreshMutate).toHaveBeenCalled();
    await answerRefresh(account);

    await waitFor(() => expect(replaceSpy).toHaveBeenCalledWith('/c/new'));
    expect(screen.getByTestId('consumer').dataset.authenticated).toBe('false');
    replaceSpy.mockRestore();
  });
});
