import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ReactNode } from 'react';
import { DRAWER_UNPAINTED, MOBILE_DRAWER_ID } from '../constants';
import UnifiedSidebar from '../UnifiedSidebar';

/**
 * A closed drawer is translated off the viewport, which hides it without taking
 * it out of the paint: iOS Safari composites the scroller inside it separately
 * and can leave that layer behind at the position it held while open, so the
 * Projects and Pinned rows keep painting over the conversation. These pin the
 * one state that cannot happen — a settled, closed drawer still being painted —
 * and the two windows where painting it is exactly the point.
 *
 * React owns the resting value here; the slide's release in useDrawerSwipe hands
 * this same value back rather than clearing the property, because React will not
 * re-assert a prop whose value it has not changed. Both sides read one constant
 * so they cannot drift apart.
 */

const mockSidebarState = { isSmallScreen: true, expanded: false, setExpanded: jest.fn() };
const mockDesktopSidebar = jest.fn();

jest.mock('@librechat/client', () => ({
  useMediaQuery: () => false,
  useRemScale: () => 1,
  pxToRem: (value: number) => `${value / 16}rem`,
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

const drawerVisibility = (expanded: boolean, isSliding: boolean): string => {
  mockSidebarState.expanded = expanded;
  const { unmount } = render(
    <MemoryRouter>
      <UnifiedSidebar isSliding={isSliding} switchToHistory={true} />
    </MemoryRouter>,
  );
  const drawer = document.getElementById(MOBILE_DRAWER_ID);
  if (drawer == null) {
    throw new Error('the mobile drawer did not render');
  }
  const { visibility } = drawer.style;
  unmount();
  return visibility;
};

describe('mobile drawer painting', () => {
  beforeEach(() => {
    mockSidebarState.isSmallScreen = true;
  });
  it('is not painted once closed and settled', () => {
    expect(drawerVisibility(false, false)).toBe(DRAWER_UNPAINTED);
  });

  /** Recoil's flip is deferred past the opening frames and the closing
   *  transition outlives it at the other end, so the committed state brackets
   *  the wrong window; `isSliding` is what covers the travel. */
  it('is painted while a slide is still travelling', () => {
    expect(drawerVisibility(false, true)).toBe('');
  });

  it('is painted while open', () => {
    expect(drawerVisibility(true, false)).toBe('');
  });
});

describe('desktop navigation labels sizing', () => {
  beforeEach(() => {
    localStorage.clear();
    mockSidebarState.isSmallScreen = false;
    mockSidebarState.expanded = true;
    mockDesktopSidebar.mockClear();
  });

  afterEach(() => {
    mockSidebarState.isSmallScreen = true;
  });

  it('adds label space without overwriting the stored panel width', () => {
    localStorage.setItem('side:width', '380');
    const sidebar = (showLabels: boolean) => (
      <MemoryRouter>
        <UnifiedSidebar switchToHistory showLabels={showLabels} />
      </MemoryRouter>
    );
    const { container, rerender } = render(sidebar(false));
    const aside = container.querySelector('aside');
    expect(aside).toHaveStyle({ width: '23.75rem' });
    rerender(sidebar(true));
    expect(aside).toHaveStyle({ width: '34.5rem' });
    expect(mockDesktopSidebar).toHaveBeenLastCalledWith(
      expect.objectContaining({
        width: 552,
        minWidth: 534,
        showLabels: true,
      }),
    );
    expect(localStorage.getItem('side:width')).toBe('380');
    rerender(sidebar(false));
    expect(aside).toHaveStyle({ width: '23.75rem' });
  });

  it('keeps labels available when the content panel is collapsed', () => {
    mockSidebarState.expanded = false;
    const { container } = render(
      <MemoryRouter>
        <UnifiedSidebar switchToHistory showLabels />
      </MemoryRouter>,
    );
    expect(container.querySelector('aside')).toHaveStyle({ width: '14rem' });
    expect(mockDesktopSidebar).toHaveBeenLastCalledWith(
      expect.objectContaining({
        width: 224,
        minWidth: 224,
        maxWidth: 224,
      }),
    );
  });

  it('does not change the mobile drawer when labels are enabled', () => {
    mockSidebarState.isSmallScreen = true;
    const { container } = render(
      <MemoryRouter>
        <UnifiedSidebar switchToHistory showLabels />
      </MemoryRouter>,
    );
    expect(container.querySelector('aside')).toBeNull();
    expect(document.getElementById(MOBILE_DRAWER_ID)).toBeInTheDocument();
    expect(mockDesktopSidebar).not.toHaveBeenCalled();
  });
});
