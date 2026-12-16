import React from 'react';
import axios from 'axios';
import { RecoilRoot } from 'recoil';
import { DndProvider } from 'react-dnd';
import { Provider, createStore } from 'jotai';
import userEvent from '@testing-library/user-event';
import { HTML5Backend } from 'react-dnd-html5-backend';
import '@testing-library/jest-dom/extend-expect';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { QueryKeys, roleDefaults, SystemRoles } from 'librechat-data-provider';
import type { TBannerResponse, TStartupConfig, TUser } from 'librechat-data-provider';
import type { TAuthContext } from '~/common';
import { COLLAPSED_WIDTH, EXPANDED_MIN, LABELED_WIDTH } from '~/components/UnifiedSidebar';
import { sidebarPresentationAtom } from '~/store/sidebarPresentation';
import { sidebarLabelsAtom } from '~/store/sidebarLabels';
import { AuthContext } from '~/hooks/AuthContext';
import Root from '../Root';

/** `react-vtree` only ships ESM exports that Jest's CJS resolver cannot load directly. */
jest.mock('react-vtree', () => ({ FixedSizeTree: () => null }), { virtual: true });

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const TEST_USER = {
  id: 'user-shell-1',
  _id: 'user-shell-1',
  name: 'Shell Tester',
  username: 'shelltester',
  email: 'shell.tester@example.test',
  role: SystemRoles.USER,
  provider: 'local',
  emailVerified: true,
  twoFactorEnabled: false,
  termsAccepted: true,
} as unknown as TUser;

const TEST_AUTH: TAuthContext = {
  user: TEST_USER,
  token: 'test-token',
  isAuthenticated: true,
  isAuthReady: true,
  error: undefined,
  login: jest.fn(),
  logout: jest.fn(),
  completeAuthentication: jest.fn(),
  setError: jest.fn(),
  roles: {
    [SystemRoles.USER]: roleDefaults[SystemRoles.USER],
  },
};

function makeStartupConfig(
  interfacePatch: Partial<NonNullable<TStartupConfig['interface']>> = {},
): TStartupConfig {
  return {
    appTitle: 'LibreChat',
    registrationEnabled: true,
    emailLoginEnabled: true,
    interface: {
      modelSelect: true,
      parameters: true,
      presets: true,
      sidePanel: true,
      ...interfacePatch,
    },
  } as unknown as TStartupConfig;
}

const BASE_STARTUP_CONFIG = makeStartupConfig();

function setupHttpMocks({
  configResponse,
  bannerResponse = null,
}: {
  configResponse: Promise<TStartupConfig> | TStartupConfig;
  bannerResponse?:
    | Promise<TBannerResponse | Record<string, never> | null>
    | TBannerResponse
    | Record<string, never>
    | null;
}) {
  return jest.spyOn(axios, 'get').mockImplementation(async (url: string) => {
    const pathname = url.split('?')[0];
    if (pathname === '/api/config') {
      return { data: await configResponse };
    }
    if (pathname === '/api/banner') {
      return { data: await bannerResponse };
    }
    if (pathname === '/health') {
      return { data: 'OK' };
    }
    if (pathname === '/api/endpoints') {
      return { data: { openAI: { order: 0, userProvide: false } } };
    }
    if (pathname === '/api/models') {
      return { data: { openAI: ['gpt-4o'] } };
    }
    if (pathname.startsWith('/api/roles/')) {
      return { data: roleDefaults[SystemRoles.USER] };
    }
    if (pathname === '/api/search/enable') {
      return { data: false };
    }
    if (pathname === '/api/convos') {
      return { data: { conversations: [], nextCursor: null } };
    }
    if (pathname === '/api/convos/unseen') {
      return { data: { unseen: [] } };
    }
    if (pathname === '/api/projects') {
      return { data: { projects: [], nextCursor: null, hasMore: false } };
    }
    if (pathname === '/api/balance') {
      return { data: { tokenCredits: 1000, autoRefillEnabled: false } };
    }
    if (pathname === '/api/agents') {
      return { data: { data: [], has_more: false } };
    }
    if (
      pathname === '/api/presets' ||
      pathname === '/api/tags' ||
      pathname === '/api/files' ||
      pathname === '/api/prompts/all' ||
      pathname.startsWith('/api/user/settings/')
    ) {
      return { data: [] };
    }
    if (pathname === '/api/files/config') {
      return { data: { endpoints: {} } };
    }
    if (pathname === '/api/keys') {
      return { data: { expiresAt: null } };
    }
    return { data: {} };
  });
}

function setMatchMedia({ reducedMotion = false }: { reducedMotion?: boolean } = {}) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: jest.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion: reduce') ? reducedMotion : false,
      media: query,
      onchange: null,
      addListener: jest.fn(),
      removeListener: jest.fn(),
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      dispatchEvent: jest.fn(),
    })),
  });
}

function renderRealRoot({
  initialPath = '/c/new',
  presentationPref = 'panel',
  labelsPref = 'default',
}: {
  initialPath?: string;
  presentationPref?: 'panel' | 'workspace';
  labelsPref?: 'default' | 'icons' | 'labels';
} = {}) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        cacheTime: 0,
      },
    },
  });
  const jotaiStore = createStore();
  jotaiStore.set(sidebarPresentationAtom, presentationPref);
  jotaiStore.set(sidebarLabelsAtom, labelsPref);

  const utils = render(
    <QueryClientProvider client={queryClient}>
      <RecoilRoot>
        <DndProvider backend={HTML5Backend}>
          <Provider store={jotaiStore}>
            <MemoryRouter initialEntries={[initialPath]}>
              <AuthContext.Provider value={TEST_AUTH}>
                <Routes>
                  <Route path="/" element={<Root />}>
                    <Route path="c/new" element={<div data-testid="chat-outlet" />} />
                    <Route
                      path="workspace/:section"
                      element={<div data-testid="workspace-outlet" />}
                    />
                    <Route path="skills" element={<div data-testid="skills-outlet" />} />
                  </Route>
                </Routes>
              </AuthContext.Provider>
            </MemoryRouter>
          </Provider>
        </DndProvider>
      </RecoilRoot>
    </QueryClientProvider>,
  );

  return { ...utils, queryClient, jotaiStore };
}

describe('Root shell integration (real UnifiedSidebar and Banner)', () => {
  let rafQueue: FrameRequestCallback[] = [];

  const flushRaf = () => {
    act(() => {
      const pending = rafQueue.splice(0);
      for (const callback of pending) {
        callback(16);
      }
    });
  };

  const installRafMock = () => {
    jest.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    jest.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
  };

  beforeEach(() => {
    localStorage.clear();
    delete window.__LIBRECHAT_CONFIG__;
    Object.defineProperty(window, 'innerWidth', {
      writable: true,
      configurable: true,
      value: 1440,
    });
    setMatchMedia({ reducedMotion: false });
    rafQueue = [];
    installRafMock();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete window.__LIBRECHAT_CONFIG__;
  });

  it('keeps /workspace/* collapsed at rail width while /api/config is pending, then re-enables transitions after settle', async () => {
    const configDeferred = createDeferred<TStartupConfig>();
    setupHttpMocks({ configResponse: configDeferred.promise });

    const { container } = renderRealRoot({ initialPath: '/workspace/conversations' });

    const aside = container.querySelector('aside[data-sidebar-shell]');
    expect(aside).toBeInTheDocument();
    expect(aside).toHaveStyle({ width: `${COLLAPSED_WIDTH / 16}rem` });
    expect(aside).toHaveAttribute('data-sidebar-transition', 'none');

    const rail = container.querySelector('[data-sidebar-labels]');
    expect(rail).toHaveAttribute('data-sidebar-transition', 'none');

    act(() => {
      configDeferred.resolve(makeStartupConfig({ sidebarPresentation: 'workspace' }));
    });

    await waitFor(() => {
      expect(rafQueue.length).toBeGreaterThan(0);
    });
    expect(aside).toHaveStyle({ width: `${COLLAPSED_WIDTH / 16}rem` });
    expect(aside).toHaveAttribute('data-sidebar-transition', 'none');

    flushRaf();
    expect(aside).not.toHaveAttribute('data-sidebar-transition');
    expect(rail).not.toHaveAttribute('data-sidebar-transition');
  });

  it('hydrates shell bootstrap before /api/config resolves and snaps without animating if caller config overrides it', async () => {
    window.__LIBRECHAT_CONFIG__ = {
      sidebarPresentation: 'workspace',
      sidebarLabels: true,
    };
    const configDeferred = createDeferred<TStartupConfig>();
    setupHttpMocks({ configResponse: configDeferred.promise });

    const { container } = renderRealRoot({ initialPath: '/c/new' });

    const aside = container.querySelector('aside[data-sidebar-shell]');
    const rail = container.querySelector('[data-sidebar-labels]');
    expect(aside).toHaveStyle({ width: `${LABELED_WIDTH / 16}rem` });
    expect(aside).toHaveAttribute('data-sidebar-transition', 'none');
    expect(rail).toHaveAttribute('data-sidebar-labels', 'true');
    expect(screen.queryByTestId('open-sidebar-button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('close-sidebar-button')).not.toBeInTheDocument();

    // Per-tenant /api/config leaves both settings unset -> caller defaults to panel mode without labels.
    act(() => {
      configDeferred.resolve(makeStartupConfig());
    });

    await waitFor(() => {
      expect(aside).toHaveStyle({ width: `${EXPANDED_MIN / 16}rem` });
    });
    // Transition remains suppressed on the commit frame so the override snaps instead of dragging.
    expect(aside).toHaveAttribute('data-sidebar-transition', 'none');
    expect(rail).toHaveAttribute('data-sidebar-labels', 'false');
    expect(screen.getByTestId('close-sidebar-button')).toBeInTheDocument();

    flushRaf();
    expect(aside).not.toHaveAttribute('data-sidebar-transition');
  });

  it('hides WorkspaceToggle from frame 0 when shell enforces sidebarLabels and reveals it if caller config leaves labels unset', async () => {
    window.__LIBRECHAT_CONFIG__ = {
      sidebarPresentation: 'workspace',
      sidebarLabels: true,
    };
    const configDeferred = createDeferred<TStartupConfig>();
    setupHttpMocks({ configResponse: configDeferred.promise });

    renderRealRoot({ initialPath: '/workspace/conversations' });

    expect(screen.queryByTestId('open-sidebar-button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('close-sidebar-button')).not.toBeInTheDocument();

    act(() => {
      configDeferred.resolve(makeStartupConfig({ sidebarPresentation: 'workspace' }));
    });

    await waitFor(() => {
      expect(screen.getByTestId('open-sidebar-button')).toBeInTheDocument();
    });
  });

  it('keeps sidebar shell and panel transitions disabled under prefers-reduced-motion after config settles', async () => {
    setMatchMedia({ reducedMotion: true });
    setupHttpMocks({ configResponse: BASE_STARTUP_CONFIG });

    const { container } = renderRealRoot({ initialPath: '/c/new' });

    const aside = container.querySelector('aside[data-sidebar-shell]');
    await waitFor(() => {
      expect(screen.getByTestId('close-sidebar-button')).toBeInTheDocument();
    });
    flushRaf();

    expect(aside).toHaveAttribute('data-sidebar-transition', 'none');
    expect(container.querySelector('[data-sidebar-labels]')).toHaveAttribute(
      'data-sidebar-transition',
      'none',
    );
    expect(container.querySelector('[data-sidebar-panel-fade]')).toHaveAttribute(
      'data-sidebar-transition',
      'none',
    );
  });

  it('renders Banner inside the flex-col shell without blank space on empty payloads and persists dismissal via Jotai', async () => {
    const user = userEvent.setup();
    setupHttpMocks({ configResponse: BASE_STARTUP_CONFIG, bannerResponse: {} });

    const { unmount, queryClient } = renderRealRoot({ initialPath: '/c/new' });
    await waitFor(() => {
      expect(queryClient.getQueryState([QueryKeys.banner])?.status).toBe('success');
    });
    expect(screen.getByTestId('app-pane')).toBeInTheDocument();
    expect(screen.queryByTestId('site-banner')).not.toBeInTheDocument();
    unmount();

    jest.restoreAllMocks();
    installRafMock();

    setupHttpMocks({
      configResponse: BASE_STARTUP_CONFIG,
      bannerResponse: {
        bannerId: 'root-shell-banner-1',
        message:
          'Scheduled maintenance tonight. <a href="https://status.example.test/outage">Status details</a>',
        persistable: false,
      } as TBannerResponse,
    });

    renderRealRoot({ initialPath: '/c/new' });

    const banner = await screen.findByTestId('site-banner');
    const appPane = screen.getByTestId('app-pane');
    const shell = banner.parentElement;
    expect(shell).toHaveClass('flex', 'h-dvh', 'flex-col');
    expect(appPane.parentElement).toHaveClass('min-h-0', 'flex-1', 'overflow-hidden');
    expect(screen.getByRole('link', { name: 'Status details' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /dismiss banner/i }));
    await waitFor(() => {
      expect(screen.queryByTestId('site-banner')).not.toBeInTheDocument();
    });
    expect(JSON.parse(localStorage.getItem('hideBannerHint') ?? '[]')).toContain(
      'root-shell-banner-1',
    );
  });
});
