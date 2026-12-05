import { createElement } from 'react';
import { atom } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import UnifiedSidebar from '../UnifiedSidebar';

/**
 * The mobile drawer collapses on Escape, but menus, listboxes, and comboboxes
 * opened from inside it portal out, so their Escape reaches the same document
 * listener. These tests mount the real UnifiedSidebar Escape listener and pin
 * which popups keep the drawer open vs. allow it to collapse.
 */

const mockSidebarState = { isSmallScreen: true, expanded: true, setExpanded: jest.fn() };
const mockSetSidebarOpen = jest.fn();
const mockDesktopToggleInstantAtom = atom(false);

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
  default: () => ({ setSidebarOpen: mockSetSidebarOpen, toggleSidebar: jest.fn() }),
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
  ChatProvider: ({ children }: { children: ReactNode }) => children,
}));

jest.mock('~/Providers', () => ({
  ChatFormProvider: ({ children }: { children: ReactNode }) => children,
  ActivePanelProvider: ({ children }: { children: ReactNode }) => children,
}));

jest.mock('~/components/SidePanel/Nav', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('../mobile', () => ({
  MobileHeader: () => null,
  MobileBottomBar: () => null,
  MobileShortcutTargets: () => null,
}));

jest.mock('../Sidebar', () => ({
  __esModule: true,
  default: () => null,
}));

const mountOpenDrawer = () =>
  render(
    createElement(
      MemoryRouter,
      null,
      createElement(UnifiedSidebar, { isSliding: false, switchToHistory: true }),
    ),
  );

const addMenu = ({ hidden }: { hidden: boolean }) => {
  const menu = document.createElement('div');
  menu.setAttribute('role', 'menu');
  if (hidden) {
    menu.setAttribute('hidden', '');
  }
  document.body.appendChild(menu);
  return menu;
};

describe('drawer Escape guard', () => {
  beforeEach(() => {
    mockSidebarState.isSmallScreen = true;
    mockSidebarState.expanded = true;
    mockSetSidebarOpen.mockClear();
  });

  afterEach(() => {
    document.body
      .querySelectorAll('[role="menu"], [role="listbox"], [role="combobox"]')
      .forEach((el) => {
        el.remove();
      });
  });

  it('stands down while a menu is open', () => {
    mountOpenDrawer();
    addMenu({ hidden: false });

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(mockSetSidebarOpen).not.toHaveBeenCalled();
  });

  it('stands down while a listbox or expanded combobox is open, then collapses once closed', () => {
    mountOpenDrawer();

    const listbox = document.createElement('div');
    listbox.setAttribute('role', 'listbox');
    document.body.appendChild(listbox);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(mockSetSidebarOpen).not.toHaveBeenCalled();

    listbox.setAttribute('hidden', '');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(mockSetSidebarOpen).toHaveBeenCalledTimes(1);
    expect(mockSetSidebarOpen).toHaveBeenLastCalledWith(false, undefined);

    mockSetSidebarOpen.mockClear();
    const combo = document.createElement('button');
    combo.setAttribute('role', 'combobox');
    combo.setAttribute('aria-expanded', 'true');
    document.body.appendChild(combo);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(mockSetSidebarOpen).not.toHaveBeenCalled();

    combo.setAttribute('aria-expanded', 'false');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(mockSetSidebarOpen).toHaveBeenCalledTimes(1);
    expect(mockSetSidebarOpen).toHaveBeenLastCalledWith(false, undefined);
  });

  it('still collapses the drawer when a closed menu lingers in the DOM', () => {
    mountOpenDrawer();
    addMenu({ hidden: true });

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(mockSetSidebarOpen).toHaveBeenCalledTimes(1);
    expect(mockSetSidebarOpen).toHaveBeenLastCalledWith(false, undefined);
  });

  it('collapses the drawer when no popup exists at all', () => {
    mountOpenDrawer();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(mockSetSidebarOpen).toHaveBeenCalledTimes(1);
    expect(mockSetSidebarOpen).toHaveBeenLastCalledWith(false, undefined);
  });

  it('stands down when an open menu sits alongside a closed one', () => {
    mountOpenDrawer();
    addMenu({ hidden: true });
    addMenu({ hidden: false });

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(mockSetSidebarOpen).not.toHaveBeenCalled();
  });
});
