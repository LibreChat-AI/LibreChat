import { atom, getDefaultStore } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import { render, fireEvent, act } from '@testing-library/react';
import type { PointerEvent as ReactPointerEvent, ReactNode, RefObject } from 'react';
import { COLLAPSED_WIDTH, DRAWER_UNPAINTED, LABELED_WIDTH, MOBILE_DRAWER_ID } from '../constants';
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

const mockDesktopToggleInstantAtom = atom(false);

jest.mock('~/hooks/Nav/useSidebarToggle', () => ({
  __esModule: true,
  default: () => ({ setSidebarOpen: jest.fn(), toggleSidebar: jest.fn() }),
  get desktopToggleInstantAtom() {
    return mockDesktopToggleInstantAtom;
  },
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
  default: (props: {
    expanded: boolean;
    width: number;
    navRef?: RefObject<HTMLElement>;
    separatorRef?: RefObject<HTMLDivElement>;
    onResizeStart: (e: ReactPointerEvent<HTMLElement>) => void;
  }) => {
    mockDesktopSidebar(props);
    return (
      <div data-testid="desktop-sidebar">
        <button type="button" data-testid="open-sidebar-button">
          {'Open'}
        </button>
        <nav ref={props.navRef}>
          <button type="button" data-testid="nav-inner-button">
            {'Inner'}
          </button>
        </nav>
        <div
          ref={props.separatorRef}
          role="separator"
          aria-label="Resize sidebar"
          aria-valuenow={Math.round(props.width)}
          tabIndex={props.expanded ? 0 : -1}
          onPointerDown={props.onResizeStart}
        />
      </div>
    );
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
        minWidth: 224,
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
        maxWidth: window.innerWidth * 0.4 + (LABELED_WIDTH - COLLAPSED_WIDTH),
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

describe('desktop imperative drag resize, instant keyboard toggle, and focus handoff', () => {
  beforeEach(() => {
    localStorage.clear();
    mockSidebarState.isSmallScreen = false;
    mockSidebarState.expanded = true;
    getDefaultStore().set(mockDesktopToggleInstantAtom, false);
    mockDesktopSidebar.mockClear();
    document.body.style.userSelect = '';
    Object.defineProperty(window, 'innerWidth', { value: 1440, writable: true });
    jest.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    jest.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
  });

  afterEach(() => {
    mockSidebarState.isSmallScreen = true;
    getDefaultStore().set(mockDesktopToggleInstantAtom, false);
    jest.restoreAllMocks();
  });

  it('ignores a queued resize when released back at the origin before paint', () => {
    jest.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
    const { getByRole } = render(
      <MemoryRouter>
        <UnifiedSidebar switchToHistory />
      </MemoryRouter>,
    );
    const handle = getByRole('separator', { name: 'Resize sidebar' });
    fireEvent(handle, new MouseEvent('pointerdown', { bubbles: true, clientX: 362 }));
    fireEvent(window, new MouseEvent('pointermove', { clientX: 480 }));
    fireEvent(window, new MouseEvent('pointerup', { clientX: 362 }));

    expect(localStorage.getItem('side:width')).toBeNull();
  });

  it('updates aside width and aria-valuenow imperatively during drag and commits once on pointerup', () => {
    const { container, getByRole } = render(
      <MemoryRouter>
        <UnifiedSidebar switchToHistory />
      </MemoryRouter>,
    );
    const aside = container.querySelector('aside') as HTMLElement;
    const separator = getByRole('separator', { name: 'Resize sidebar' });
    const rendersBeforeDrag = mockDesktopSidebar.mock.calls.length;

    fireEvent.pointerDown(separator, {
      pointerId: 1,
      pointerType: 'mouse',
      button: 0,
      clientX: 362,
    });
    expect(document.body.style.userSelect).toBe('none');

    for (let x = 380; x <= 480; x += 20) {
      const moveEvent = new Event('pointermove') as PointerEvent & {
        pointerId: number;
        clientX: number;
      };
      Object.defineProperty(moveEvent, 'pointerId', { value: 1 });
      Object.defineProperty(moveEvent, 'clientX', { value: x });
      window.dispatchEvent(moveEvent);
    }

    // Zero React re-renders during drag; DOM reflects the dragged width immediately.
    expect(mockDesktopSidebar.mock.calls.length).toBe(rendersBeforeDrag);
    expect(aside.style.width).toBe('30rem');
    expect(separator.getAttribute('aria-valuenow')).toBe('480');
    expect(localStorage.getItem('side:width')).toBeNull();

    const upEvent = new Event('pointerup') as PointerEvent & { pointerId: number };
    Object.defineProperty(upEvent, 'pointerId', { value: 1 });
    act(() => {
      window.dispatchEvent(upEvent);
    });

    expect(document.body.style.userSelect).toBe('');
    expect(localStorage.getItem('side:width')).toBe('480');
    expect(mockDesktopSidebar.mock.calls.length).toBe(rendersBeforeDrag + 1);
  });

  it('reverts draft width and cleans up userSelect on pointercancel or window blur', () => {
    const { container, getByRole } = render(
      <MemoryRouter>
        <UnifiedSidebar switchToHistory />
      </MemoryRouter>,
    );
    const aside = container.querySelector('aside') as HTMLElement;
    const separator = getByRole('separator', { name: 'Resize sidebar' });

    fireEvent.pointerDown(separator, {
      pointerId: 2,
      pointerType: 'mouse',
      button: 0,
      clientX: 362,
    });
    const moveEvent = new Event('pointermove') as PointerEvent;
    Object.defineProperty(moveEvent, 'pointerId', { value: 2 });
    Object.defineProperty(moveEvent, 'clientX', { value: 500 });
    window.dispatchEvent(moveEvent);
    expect(aside.style.width).toBe('31.25rem');

    window.dispatchEvent(new Event('pointercancel'));
    expect(document.body.style.userSelect).toBe('');
    expect(aside.style.width).toBe('22.625rem');
    expect(localStorage.getItem('side:width')).toBeNull();

    // Repeat with window blur
    fireEvent.pointerDown(separator, {
      pointerId: 3,
      pointerType: 'mouse',
      button: 0,
      clientX: 362,
    });
    const moveAgain = new Event('pointermove') as PointerEvent;
    Object.defineProperty(moveAgain, 'pointerId', { value: 3 });
    Object.defineProperty(moveAgain, 'clientX', { value: 490 });
    window.dispatchEvent(moveAgain);
    window.dispatchEvent(new Event('blur'));
    expect(document.body.style.userSelect).toBe('');
    expect(aside.style.width).toBe('22.625rem');
    expect(localStorage.getItem('side:width')).toBeNull();
  });

  it('preserves the collapsed rail width when the sidebar collapses mid-drag', () => {
    const { container, getByRole, rerender } = render(
      <MemoryRouter>
        <UnifiedSidebar switchToHistory isSliding={false} />
      </MemoryRouter>,
    );
    const aside = container.querySelector('aside') as HTMLElement;
    const separator = getByRole('separator', { name: 'Resize sidebar' });

    fireEvent.pointerDown(separator, {
      pointerId: 4,
      pointerType: 'mouse',
      button: 0,
      clientX: 362,
    });
    const moveEvent = new Event('pointermove') as PointerEvent;
    Object.defineProperty(moveEvent, 'pointerId', { value: 4 });
    Object.defineProperty(moveEvent, 'clientX', { value: 500 });
    window.dispatchEvent(moveEvent);
    expect(aside.style.width).toBe('31.25rem');

    // Collapsing mid-drag cancels the resize and keeps the collapsed rail width (52px = 3.25rem)
    mockSidebarState.expanded = false;
    rerender(
      <MemoryRouter>
        <UnifiedSidebar switchToHistory isSliding={true} />
      </MemoryRouter>,
    );

    expect(document.body.style.userSelect).toBe('');
    expect(aside.style.width).toBe('3.25rem');
    expect(separator.getAttribute('aria-valuenow')).toBe('52');
    expect(localStorage.getItem('side:width')).toBeNull();
  });

  it('suppresses desktop transition on keyboard toggle and moves focus out of collapsing nav', () => {
    const queuedFrames: FrameRequestCallback[] = [];
    (window.requestAnimationFrame as jest.Mock).mockImplementation((cb: FrameRequestCallback) => {
      queuedFrames.push(cb);
      return queuedFrames.length;
    });
    getDefaultStore().set(mockDesktopToggleInstantAtom, true);
    const { container, rerender, getByTestId } = render(
      <MemoryRouter>
        <UnifiedSidebar switchToHistory />
      </MemoryRouter>,
    );
    const aside = container.querySelector('aside') as HTMLElement;
    expect(aside.getAttribute('data-sidebar-transition')).toBe('none');
    act(() => {
      while (queuedFrames.length > 0) {
        queuedFrames.shift()?.(0);
      }
    });
    expect(getDefaultStore().get(mockDesktopToggleInstantAtom)).toBe(false);

    // Focus inside nav, then collapse panel -> focus hands off to open-sidebar-button
    const innerBtn = getByTestId('nav-inner-button');
    innerBtn.focus();
    expect(document.activeElement).toBe(innerBtn);

    mockSidebarState.expanded = false;
    rerender(
      <MemoryRouter>
        <UnifiedSidebar switchToHistory isSliding={true} />
      </MemoryRouter>,
    );
    expect(document.activeElement).toBe(getByTestId('open-sidebar-button'));

    // Focus outside aside (e.g. composer) is NOT stolen on collapse
    mockSidebarState.expanded = true;
    rerender(
      <MemoryRouter>
        <UnifiedSidebar switchToHistory isSliding={false} />
      </MemoryRouter>,
    );
    const externalInput = document.createElement('textarea');
    document.body.append(externalInput);
    externalInput.focus();

    mockSidebarState.expanded = false;
    rerender(
      <MemoryRouter>
        <UnifiedSidebar switchToHistory isSliding={true} />
      </MemoryRouter>,
    );
    expect(document.activeElement).toBe(externalInput);
    externalInput.remove();
  });
});
