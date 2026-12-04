import React from 'react';
import { RecoilRoot } from 'recoil';
import { Provider, createStore } from 'jotai';
import '@testing-library/jest-dom/extend-expect';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { ReactNode } from 'react';
import { sidebarPresentationAtom } from '~/store/sidebarPresentation';
import { sidebarLabelsAtom } from '~/store/sidebarLabels';
import Root from '../Root';

const mockUnifiedSidebar = jest.fn();
const mockBanner = jest.fn();
let mockStartupConfig: {
  data?: { interface?: { sidebarPresentation?: 'panel' | 'workspace'; sidebarLabels?: boolean } };
  isSuccess: boolean;
  error: unknown;
} = { data: undefined, isSuccess: false, error: null };

jest.mock('@librechat/client', () => ({
  useMediaQuery: () => false,
}));

jest.mock('~/hooks', () => ({
  useFileMap: () => undefined,
  useAgentsMap: () => undefined,
  useAuthContext: () => ({ isAuthenticated: true, logout: jest.fn(), user: { id: 'u1' } }),
  useReplyAlerts: () => undefined,
  useUnseenBadge: () => undefined,
  useReplyWatcher: () => undefined,
  useSearchEnabled: () => undefined,
  useCatalogWarmup: () => undefined,
  useMessagesRetention: () => undefined,
  useAssistantsMap: () => undefined,
  useUnseenConversations: () => undefined,
}));

jest.mock('~/Providers', () => ({
  PromptGroupsProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  AssistantsMapContext: { Provider: ({ children }: { children: ReactNode }) => <>{children}</> },
  AgentsMapContext: { Provider: ({ children }: { children: ReactNode }) => <>{children}</> },
  SetConvoProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  FileMapContext: { Provider: ({ children }: { children: ReactNode }) => <>{children}</> },
  MCPAppsPolicyProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

jest.mock('~/Providers/ComposerHostContext', () => ({
  ComposerHostProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  appComposerHost: {},
}));
jest.mock('~/Providers/StreamHostContext', () => ({
  StreamHostProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  appStreamHost: {},
}));
jest.mock('~/Providers/SteerHostContext', () => ({
  SteerHostProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  appSteerHost: {},
}));
jest.mock('~/Providers/ChatHostContext', () => ({
  ChatHostProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  appChatHost: {},
}));
jest.mock('~/hooks/Files/useDraftUndo', () => ({
  __esModule: true,
  default: () => ({}),
  DraftUndoContext: { Provider: ({ children }: { children: ReactNode }) => <>{children}</> },
}));
jest.mock('~/components/Chat/Messages/Content/Parts/useLazyHighlight', () => ({
  CodeHighlightThrottleContext: {
    Provider: ({ children }: { children: ReactNode }) => <>{children}</>,
  },
  normalizeCodeHighlightThrottleMs: () => 300,
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => mockStartupConfig,
  useUserTermsQuery: () => ({ data: undefined }),
  useHealthCheck: () => undefined,
}));
jest.mock('~/hooks/useKeyboardShortcuts', () => ({ __esModule: true, default: () => undefined }));
jest.mock('~/hooks/Nav/useDrawerDismiss', () => ({
  __esModule: true,
  default: () => ({ isSliding: false, onScrimClick: jest.fn() }),
}));
jest.mock('~/hooks/Nav/useSidebarToggle', () => ({
  __esModule: true,
  default: () => ({ setSidebarOpen: jest.fn() }),
}));
jest.mock('~/hooks/Nav/useSidebarState', () => ({
  __esModule: true,
  default: () => ({ isSmallScreen: false, expanded: true, setExpanded: jest.fn() }),
}));
jest.mock('~/hooks/Nav/useDrawerSwipe', () => ({ __esModule: true, default: () => undefined }));
jest.mock('~/components/UnifiedSidebar', () => ({
  UnifiedSidebar: (props: Record<string, unknown>) => {
    mockUnifiedSidebar(props);
    return <aside data-testid="mock-sidebar" />;
  },
  MOBILE_DRAWER_WIDTH_VAR: '--mobile-drawer-width',
  MOBILE_DRAWER_STRIP_WIDTH: '80%',
  MOBILE_DRAWER_FULL_WIDTH: '100%',
}));
jest.mock('~/components/UnifiedSidebar/mobile', () => ({
  MobileDrawerScrim: () => null,
}));
jest.mock('~/components/Banners', () => ({
  Banner: (props: Record<string, unknown>) => {
    mockBanner(props);
    return <div data-testid="mock-banner" />;
  },
}));
jest.mock('~/components/Nav/KeyboardShortcutsDialog', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('~/components/Nav/KeyboardDeleteDialog', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('~/components/System/AnalyticsConsent', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('~/components/Workspace/Editor/Host', () => ({ __esModule: true, default: () => null }));
jest.mock('~/components/Nav/Settings', () => ({ __esModule: true, default: () => null }));
jest.mock('~/components/ui', () => ({ TermsAndConditionsModal: () => null }));
jest.mock('../ChatSettings', () => ({
  __esModule: true,
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
jest.mock('../Record', () => ({ __esModule: true, default: () => null }));

function renderRoot(pathname: string) {
  const store = createStore();
  store.set(sidebarPresentationAtom, 'panel');
  store.set(sidebarLabelsAtom, 'default');
  return render(
    <RecoilRoot>
      <Provider store={store}>
        <MemoryRouter initialEntries={[pathname]}>
          <Routes>
            <Route path="/" element={<Root />}>
              <Route path="c/new" element={<div data-testid="chat-route" />} />
              <Route path="workspace/:section" element={<div data-testid="workspace-route" />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </Provider>
    </RecoilRoot>,
  );
}

describe('Root shell boot layout', () => {
  beforeEach(() => {
    mockUnifiedSidebar.mockClear();
    mockBanner.mockClear();
    mockStartupConfig = { data: undefined, isSuccess: false, error: null };
    delete window.__LIBRECHAT_CONFIG__;
  });

  afterEach(() => {
    delete window.__LIBRECHAT_CONFIG__;
  });

  it('uses a flex column for Banner and app shell without JS height measurement props', () => {
    renderRoot('/c/new');

    const banner = screen.getByTestId('mock-banner');
    const shellColumn = banner.parentElement;
    expect(shellColumn).toHaveClass('flex', 'h-dvh', 'flex-col');
    expect(mockBanner).toHaveBeenCalledWith({});

    const appPane = screen.getByTestId('app-pane');
    const bodyRow = appPane.parentElement;
    expect(bodyRow).toHaveClass('flex', 'min-h-0', 'flex-1', 'overflow-hidden');
    expect(bodyRow?.style.height).toBe('');
  });

  it('starts /workspace/* routes in workspace presentation before /api/config resolves', () => {
    renderRoot('/workspace/conversations');

    expect(mockUnifiedSidebar).toHaveBeenLastCalledWith(
      expect.objectContaining({
        presentation: 'workspace',
        showLabels: false,
        configSettled: false,
      }),
    );
  });

  it('hydrates sidebarPresentation and sidebarLabels from the HTML shell before /api/config resolves, then prefers /api/config', () => {
    window.__LIBRECHAT_CONFIG__ = {
      sidebarPresentation: 'workspace',
      sidebarLabels: true,
    };

    const { rerender } = renderRoot('/c/new');
    expect(mockUnifiedSidebar).toHaveBeenLastCalledWith(
      expect.objectContaining({
        presentation: 'workspace',
        showLabels: true,
        configSettled: false,
      }),
    );

    mockStartupConfig = {
      data: { interface: { sidebarPresentation: 'panel', sidebarLabels: false } },
      isSuccess: true,
      error: null,
    };
    const store = createStore();
    store.set(sidebarPresentationAtom, 'panel');
    store.set(sidebarLabelsAtom, 'default');
    rerender(
      <RecoilRoot>
        <Provider store={store}>
          <MemoryRouter initialEntries={['/c/new']}>
            <Routes>
              <Route path="/" element={<Root />}>
                <Route path="c/new" element={<div data-testid="chat-route" />} />
                <Route path="workspace/:section" element={<div data-testid="workspace-route" />} />
              </Route>
            </Routes>
          </MemoryRouter>
        </Provider>
      </RecoilRoot>,
    );

    expect(mockUnifiedSidebar).toHaveBeenLastCalledWith(
      expect.objectContaining({
        presentation: 'panel',
        showLabels: false,
        configSettled: true,
      }),
    );
  });

  it('marks sidebar config settled when /api/config errors so user toggles keep working', () => {
    mockStartupConfig = { data: undefined, isSuccess: false, error: new Error('unavailable') };
    renderRoot('/c/new');
    expect(mockUnifiedSidebar).toHaveBeenLastCalledWith(
      expect.objectContaining({
        configSettled: true,
      }),
    );
  });
});
