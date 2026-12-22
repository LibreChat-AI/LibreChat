import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { NavLink } from '~/common';
import { createBalanceTestHarness } from 'test/balance';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/hooks/useKeyboardShortcuts', () => ({
  useShortcutAriaKey: () => 'Meta+Shift+S',
}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  Button: jest
    .requireActual<typeof import('react')>('react')
    .forwardRef<
      HTMLButtonElement,
      React.ComponentProps<'button'>
    >(({ children, ...props }, ref) => (
      <button ref={ref} {...props}>
        {children}
      </button>
    )),
  Sidebar: (props: React.ComponentProps<'svg'>) => <svg data-testid="sidebar-icon" {...props} />,
  Skeleton: () => <div data-testid="skeleton" />,
  TooltipAnchor: ({ render: trigger }: { render: React.ReactNode }) => trigger,
}));

jest.mock('../Switcher', () => ({
  __esModule: true,
  default: () => <div data-testid="panel-switcher" />,
}));

jest.mock('../NewChat', () => ({
  __esModule: true,
  default: () => <div data-testid="nav-new-chat-fab" />,
}));

jest.mock('~/components/Nav/AccountSettings', () => ({
  __esModule: true,
  default: () => <div data-testid="nav-user" />,
}));

jest.mock('~/components/Chat/Menus/OpenSidebar', () => ({
  CLOSE_SIDEBAR_ID: 'close-sidebar-button',
}));

import Header from '../Header';

const links = [] as NavLink[];
let harness: ReturnType<typeof createBalanceTestHarness>;
function Wrapper({ children }: { children: React.ReactNode }) {
  return (
    <MemoryRouter>
      <harness.Wrapper>{children}</harness.Wrapper>
    </MemoryRouter>
  );
}

describe('mobile drawer header', () => {
  beforeEach(() => {
    harness = createBalanceTestHarness();
  });
  afterEach(() => {
    cleanup();
    harness.client.clear();
  });

  it('renders account usage with the drawer providers', async () => {
    render(
      <Header
        links={links}
        expanded={true}
        onClose={jest.fn()}
        onNewChat={jest.fn()}
        switchToHistory={true}
      />,
      { wrapper: Wrapper },
    );
    fireEvent.click(await screen.findByRole('button', { name: /^Usage/ }));
    const card = await screen.findByRole('dialog', { name: 'Account usage' });
    expect(await within(card).findByTestId('balance-value')).toHaveTextContent(
      '1,900,000 credits used',
    );
    expect(harness.getBalance).toHaveBeenCalledTimes(1);
  });
  it('claims the close identity while the drawer is open', () => {
    render(
      <Header
        links={links}
        expanded={true}
        onClose={jest.fn()}
        onNewChat={jest.fn()}
        switchToHistory={true}
      />,
      {
        wrapper: Wrapper,
      },
    );

    const close = screen.getByTestId('close-sidebar-button');
    expect(close).toHaveAttribute('id', 'close-sidebar-button');
    expect(close).toHaveAttribute('aria-expanded', 'true');
  });

  /**
   * The drawer stays mounted while closed so it can slide, and a translated
   * element still counts as visible — so anything probing for the close button
   * would find one sitting off-viewport and act on it.
   */
  it('gives up that identity once closed', () => {
    render(
      <Header
        links={links}
        expanded={false}
        onClose={jest.fn()}
        onNewChat={jest.fn()}
        switchToHistory={true}
      />,
      {
        wrapper: Wrapper,
      },
    );

    expect(screen.queryByTestId('close-sidebar-button')).not.toBeInTheDocument();
    expect(document.getElementById('close-sidebar-button')).toBeNull();
  });

  /** The only close control while open, so its binding must be discoverable here. */
  it('advertises the toggle shortcut on the close control', () => {
    render(
      <Header
        links={links}
        expanded={true}
        onClose={jest.fn()}
        onNewChat={jest.fn()}
        switchToHistory={true}
      />,
      {
        wrapper: Wrapper,
      },
    );

    expect(screen.getByTestId('close-sidebar-button')).toHaveAttribute(
      'aria-keyshortcuts',
      'Meta+Shift+S',
    );
  });

  it('keeps the closed drawer out of the tab order', () => {
    render(
      <Header
        links={links}
        expanded={false}
        onClose={jest.fn()}
        onNewChat={jest.fn()}
        switchToHistory={true}
      />,
      {
        wrapper: Wrapper,
      },
    );

    expect(screen.getByLabelText('com_nav_close_sidebar')).toHaveAttribute('tabindex', '-1');
  });

  /**
   * Opening makes the chat pane inert, so keyboard/AT focus must move into
   * the drawer. The commit itself drives the handoff — a wall-clock timer
   * races the deferred state flip and silently misses when the flip
   * outlasts it (the id does not exist until `expanded` commits).
   */
  it('moves focus to the toggle when the drawer opens', () => {
    const { rerender } = render(
      <Header
        links={links}
        expanded={false}
        onClose={jest.fn()}
        onNewChat={jest.fn()}
        switchToHistory={true}
      />,
      {
        wrapper: Wrapper,
      },
    );
    expect(document.activeElement).toBe(document.body);

    rerender(
      <Header
        links={links}
        expanded={true}
        onClose={jest.fn()}
        onNewChat={jest.fn()}
        switchToHistory={true}
      />,
    );

    expect(document.activeElement).toBe(screen.getByTestId('close-sidebar-button'));
  });

  it('never steals focus while closed', () => {
    render(
      <Header
        links={links}
        expanded={false}
        onClose={jest.fn()}
        onNewChat={jest.fn()}
        switchToHistory={true}
      />,
      {
        wrapper: Wrapper,
      },
    );

    expect(document.activeElement).toBe(document.body);
  });

  /**
   * The toggle mirrors the chat header's OpenSidebar (same icon, same shared
   * Button variant, same far-left slot), so the drawer reads as the one
   * persistent control flipping state rather than a new X appearing elsewhere.
   */
  it('leads the row with the shared header-action toggle', () => {
    const { container } = render(
      <Header
        links={links}
        expanded={true}
        onClose={jest.fn()}
        onNewChat={jest.fn()}
        switchToHistory={true}
      />,
      {
        wrapper: Wrapper,
      },
    );

    const toggle = screen.getByTestId('close-sidebar-button');
    expect(container.firstElementChild?.firstElementChild).toBe(toggle);
    expect(toggle).toHaveAttribute('variant', 'header-action');
    expect(toggle.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });

  /** New chat took the marketplace icon's slot. It belongs beside the panel
   *  switcher because it means the same thing whichever panel is showing, which
   *  is exactly why it no longer repeats under each panel's contents. */
  it('carries new chat in the strip, and not the marketplace', () => {
    render(
      <Header
        links={links}
        expanded={true}
        onClose={jest.fn()}
        onNewChat={jest.fn()}
        switchToHistory={true}
      />,
      {
        wrapper: Wrapper,
      },
    );

    expect(screen.getByTestId('nav-new-chat-fab')).toBeInTheDocument();
    expect(screen.queryByTestId('nav-agents-marketplace-button')).not.toBeInTheDocument();
  });
});
