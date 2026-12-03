import { Provider, createStore } from 'jotai';
import { fireEvent, render, screen } from '@testing-library/react';
import { sidebarLabelsAtom } from '~/store/sidebarLabels';
import WorkspaceToggle from './Toggle';

let mockMobile = false;
let mockConfigured: boolean | undefined;

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/hooks/Nav/useDrawerViewport', () => ({
  __esModule: true,
  default: () => mockMobile,
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data:
      mockConfigured === undefined ? undefined : { interface: { sidebarLabels: mockConfigured } },
  }),
}));

jest.mock('~/components/Chat/Menus/OpenSidebar', () => ({
  __esModule: true,
  CLOSE_SIDEBAR_ID: 'close-sidebar-button',
  default: ({ testId }: { testId?: string }) => <button type="button" data-testid={testId} />,
}));

function mount(preference: 'default' | 'icons' | 'labels' = 'default') {
  const store = createStore();
  store.set(sidebarLabelsAtom, preference);
  render(
    <Provider store={store}>
      <WorkspaceToggle />
    </Provider>,
  );
  return store;
}

describe('workspace navigation toggle', () => {
  beforeEach(() => {
    localStorage.clear();
    mockMobile = false;
    mockConfigured = undefined;
  });

  it('toggles icon and labeled navigation from the rail control', () => {
    const store = mount();
    const open = screen.getByTestId('open-sidebar-button');
    expect(open).toHaveAttribute('aria-label', 'com_nav_open_sidebar');
    expect(open).toHaveAttribute('aria-expanded', 'false');
    expect(open).toHaveClass('hover:bg-surface-nav-hover', 'h-9', 'w-9');
    expect(open.querySelector('[data-sidebar-navigation-label]')).toHaveAttribute(
      'aria-hidden',
      'true',
    );

    fireEvent.click(open);

    expect(store.get(sidebarLabelsAtom)).toBe('labels');
    const close = screen.getByTestId('close-sidebar-button');
    expect(close).toHaveAttribute('aria-label', 'com_nav_close_sidebar');
    expect(close).toHaveAttribute('aria-expanded', 'true');
    expect(close).toHaveAttribute('id', 'close-sidebar-button');
    expect(close).toHaveClass('w-full');
    expect(close.querySelector('[data-sidebar-navigation-label]')).toHaveAttribute(
      'aria-hidden',
      'false',
    );
    expect(close.querySelector('[data-sidebar-navigation-label]')).toHaveTextContent(
      'com_nav_close_sidebar',
    );
    expect(close.querySelector('svg')).toHaveClass('rtl:-scale-x-100');

    fireEvent.click(close);
    expect(store.get(sidebarLabelsAtom)).toBe('icons');
    expect(screen.getByTestId('open-sidebar-button')).toBeInTheDocument();
  });

  it.each([true, false])('hides the desktop control when YAML enforces %s', (configured) => {
    mockConfigured = configured;
    const preference = configured ? 'icons' : 'labels';
    const store = mount(preference);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(store.get(sidebarLabelsAtom)).toBe(preference);
  });

  it('keeps the mobile drawer opener when labels are enforced', () => {
    mockMobile = true;
    mockConfigured = true;
    mount();
    expect(screen.getByTestId('workspace-navigation-toggle')).toBeInTheDocument();
    expect(screen.queryByTestId('close-sidebar-button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('open-sidebar-button')).not.toBeInTheDocument();
  });
});
