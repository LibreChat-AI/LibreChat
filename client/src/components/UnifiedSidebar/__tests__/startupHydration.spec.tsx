import { Provider, createStore } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import { act, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import '@testing-library/jest-dom/extend-expect';
import { COLLAPSED_WIDTH, LABELED_WIDTH } from '../constants';
import WorkspaceToggle from '~/components/Workspace/Toggle';
import UnifiedSidebar from '../UnifiedSidebar';

const mockSidebarState = { isSmallScreen: false, expanded: true, setExpanded: jest.fn() };
const mockDesktopSidebar = jest.fn();
let mockReducedMotion = false;
let mockStartupConfig: {
  data?: { interface?: { sidebarLabels?: boolean; sidebarPresentation?: 'panel' | 'workspace' } };
  isSuccess?: boolean;
} = { data: undefined, isSuccess: false };

jest.mock('@librechat/client', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
  Sidebar: () => <span />,
  TooltipAnchor: ({ render: node }: { render: ReactNode }) => <>{node}</>,
  useMediaQuery: () => mockReducedMotion,
  useRemScale: () => 1,
  pxToRem: (value: number) => `${value / 16}rem`,
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => mockStartupConfig,
}));

jest.mock('~/hooks/Nav/useSidebarState', () => ({
  __esModule: true,
  default: () => mockSidebarState,
}));

jest.mock('~/hooks/Nav/useSidebarToggle', () => ({
  __esModule: true,
  default: () => ({ setSidebarOpen: jest.fn(), toggleSidebar: jest.fn() }),
}));

jest.mock('~/hooks/Nav/useUnifiedSidebarLinks', () => ({
  __esModule: true,
  default: () => [],
}));

jest.mock('~/hooks/Nav/useDrawerViewport', () => ({
  __esModule: true,
  default: () => false,
}));

jest.mock('~/hooks/Nav/useDirection', () => ({
  __esModule: true,
  default: () => 'ltr',
  inlineSide: () => 'right',
}));

jest.mock('~/components/UnifiedSidebar/icons/Icon', () => ({
  __esModule: true,
  default: () => <span />,
}));

jest.mock('~/components/Chat/Menus/OpenSidebar', () => ({
  __esModule: true,
  CLOSE_SIDEBAR_ID: 'close-sidebar',
  default: () => <button type="button" data-testid="workspace-navigation-toggle" />,
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useShowMarketplace: () => false,
}));

jest.mock('@librechat/chat/react', () => ({
  ...jest.requireActual('@librechat/chat/react'),
  ChatProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

jest.mock('~/Providers', () => ({
  ChatFormProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  ActivePanelProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

jest.mock('~/components/SidePanel/Nav', () => ({
  __esModule: true,
  default: () => <div data-testid="side-panel-nav" />,
}));

jest.mock('../mobile', () => ({
  MobileHeader: () => <div data-testid="mobile-header" />,
  MobileBottomBar: () => <div data-testid="mobile-bottom-bar" />,
  MobileShortcutTargets: () => <div data-testid="mobile-shortcut-targets" />,
}));

jest.mock('../Sidebar', () => ({
  __esModule: true,
  default: (props: object) => {
    mockDesktopSidebar(props);
    return <div data-testid="desktop-sidebar" />;
  },
}));

describe('desktop sidebar startup hydration', () => {
  let rafQueue: FrameRequestCallback[] = [];
  let rafSpy: jest.SpyInstance;
  let cancelRafSpy: jest.SpyInstance;

  beforeEach(() => {
    localStorage.clear();
    delete window.__LIBRECHAT_CONFIG__;
    mockSidebarState.isSmallScreen = false;
    mockSidebarState.expanded = true;
    mockReducedMotion = false;
    mockDesktopSidebar.mockClear();
    mockStartupConfig = { data: undefined, isSuccess: false };
    rafQueue = [];
    rafSpy = jest.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    cancelRafSpy = jest.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
  });

  afterEach(() => {
    rafSpy.mockRestore();
    cancelRafSpy.mockRestore();
    delete window.__LIBRECHAT_CONFIG__;
  });

  it('starts collapsed at rail width on /workspace/* even before presentation flips from panel', () => {
    const { container } = render(
      <MemoryRouter initialEntries={['/workspace/conversations']}>
        <UnifiedSidebar switchToHistory presentation="panel" configSettled={false} />
      </MemoryRouter>,
    );

    const aside = container.querySelector('aside');
    expect(aside).toHaveStyle({ width: `${COLLAPSED_WIDTH / 16}rem` });
    expect(aside).toHaveAttribute('data-sidebar-shell', '');
    expect(aside).toHaveAttribute('data-sidebar-transition', 'none');
    expect(mockDesktopSidebar).toHaveBeenLastCalledWith(
      expect.objectContaining({
        expanded: false,
        animateLayout: false,
        width: COLLAPSED_WIDTH,
      }),
    );
  });

  it('snaps late config overrides without animating width, then re-enables transitions on the next frame', () => {
    const { container, rerender } = render(
      <MemoryRouter initialEntries={['/c/new']}>
        <UnifiedSidebar
          switchToHistory
          showLabels={false}
          presentation="panel"
          configSettled={false}
        />
      </MemoryRouter>,
    );

    const aside = container.querySelector('aside');
    expect(aside).toHaveAttribute('data-sidebar-transition', 'none');

    rerender(
      <MemoryRouter initialEntries={['/c/new']}>
        <UnifiedSidebar
          switchToHistory
          showLabels={true}
          presentation="workspace"
          configSettled={true}
        />
      </MemoryRouter>,
    );

    // On the exact render that applies late config, transition stays 'none' so layout snaps in one frame.
    expect(aside).toHaveStyle({ width: `${LABELED_WIDTH / 16}rem` });
    expect(aside).toHaveAttribute('data-sidebar-transition', 'none');
    expect(mockDesktopSidebar).toHaveBeenLastCalledWith(
      expect.objectContaining({
        expanded: false,
        showLabels: true,
        workspace: true,
        animateLayout: false,
      }),
    );

    act(() => {
      const pending = rafQueue.splice(0);
      for (const callback of pending) {
        callback(16);
      }
    });

    // After the hydrated frame has painted, user-driven transitions are re-enabled.
    expect(aside).not.toHaveAttribute('data-sidebar-transition');
    expect(mockDesktopSidebar).toHaveBeenLastCalledWith(
      expect.objectContaining({ animateLayout: true }),
    );
  });

  it('keeps sidebar width and child layout transitions disabled under prefers-reduced-motion', () => {
    mockReducedMotion = true;
    const { container } = render(
      <MemoryRouter initialEntries={['/c/new']}>
        <UnifiedSidebar
          switchToHistory
          showLabels={false}
          presentation="panel"
          configSettled={true}
        />
      </MemoryRouter>,
    );

    const aside = container.querySelector('aside');
    expect(aside).toHaveAttribute('data-sidebar-transition', 'none');
    expect(mockDesktopSidebar).toHaveBeenLastCalledWith(
      expect.objectContaining({ animateLayout: false }),
    );
  });

  it('hides WorkspaceToggle from frame 0 when the shell enforces sidebarLabels, and respects resolved config overrides', () => {
    window.__LIBRECHAT_CONFIG__ = { sidebarLabels: true };
    const store = createStore();
    const { rerender } = render(
      <Provider store={store}>
        <WorkspaceToggle />
      </Provider>,
    );
    expect(screen.queryByTestId('open-sidebar-button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('close-sidebar-button')).not.toBeInTheDocument();

    // Per-tenant /api/config leaves sidebarLabels unset -> toggle becomes available.
    mockStartupConfig = { data: { interface: {} }, isSuccess: true };
    rerender(
      <Provider store={store}>
        <WorkspaceToggle />
      </Provider>,
    );
    expect(screen.getByTestId('open-sidebar-button')).toBeInTheDocument();
  });
});
