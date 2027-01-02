import React from 'react';
import { getDefaultStore } from 'jotai';
import '@testing-library/jest-dom/extend-expect';
import { MemoryRouter } from 'react-router-dom';
import { MessagesSquare, NotebookPen } from 'lucide-react';
import { QueryKeys, SystemRoles, roleDefaults } from 'librechat-data-provider';
import { act, cleanup, render, fireEvent, screen, within, waitFor } from '@testing-library/react';
import type { TUser } from 'librechat-data-provider';
import type { TAuthContext } from '~/common';
import type { NavLink } from '~/common';
import { leaveGuardAtom, useRegisterLeaveGuard } from '~/components/Workspace/Page/guard';
import { ActivePanelProvider, DEFAULT_PANEL, activePanelAtom } from '~/Providers';
import { createBalanceTestHarness } from 'test/balance';
import { AuthContext } from '~/hooks/AuthContext';

const mockNewConversation = jest.fn();
const mockClearMessagesCache = jest.fn();

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useNewConvo: () => ({ newConversation: mockNewConversation }),
  useShowMarketplace: () => false,
}));

/**
 * Stands in for the real hook, which reaches `useNewConvo` by deep path and so
 * escapes the `~/hooks` mock above. Mirrors its contract closely enough that
 * the panel-switch assertions still exercise the `onNewChat` wiring.
 */
jest.mock('~/hooks/Conversations/useNewChat', () => ({
  __esModule: true,
  default: ({ onNewChat }: { onNewChat?: () => void } = {}) => ({
    newConversation: mockNewConversation,
    startNewChat: () => {
      mockNewConversation();
      onNewChat?.();
    },
    handleNewChatClick: (event: React.MouseEvent<HTMLElement>) => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
      }
      event.preventDefault();
      mockClearMessagesCache();
      mockNewConversation();
      onNewChat?.();
    },
  }),
}));

jest.mock('~/components/Chat/Menus/OpenSidebar', () => ({
  CLOSE_SIDEBAR_ID: 'close-sidebar',
}));

jest.mock('~/components/Workspace/Toggle', () => ({
  __esModule: true,
  default: function WorkspaceToggle() {
    return <button type="button" data-testid="workspace-navigation-toggle" />;
  },
}));

jest.mock('~/components/Nav/AccountSettings', () => ({
  __esModule: true,
  default: () => <div data-testid="account-settings" />,
}));

import ExpandedPanel from '../ExpandedPanel';

const createLinks = (): NavLink[] => [
  {
    title: 'com_ui_chats' as const,
    icon: MessagesSquare,
    id: DEFAULT_PANEL,
  },
  {
    title: 'com_ui_prompts' as const,
    icon: NotebookPen,
    id: 'prompts',
  },
];

let harness: ReturnType<typeof createBalanceTestHarness>;

function renderPanel({
  expanded = true,
  links = createLinks(),
  onCollapse = jest.fn(),
  onExpand = jest.fn(),
  onNavigate,
  initialPanel = DEFAULT_PANEL,
  switchToHistory = true,
  showLabels = false,
  workspace = false,
  route = '/',
}: {
  expanded?: boolean;
  links?: NavLink[];
  onCollapse?: jest.Mock;
  onExpand?: jest.Mock;
  onNavigate?: jest.Mock;
  initialPanel?: string;
  switchToHistory?: boolean;
  showLabels?: boolean;
  workspace?: boolean;
  route?: string;
} = {}) {
  getDefaultStore().set(activePanelAtom, initialPanel);

  const result = render(
    <MemoryRouter initialEntries={[route]}>
      <harness.Wrapper>
        <ActivePanelProvider>
          <ExpandedPanel
            links={links}
            expanded={expanded}
            onCollapse={onCollapse}
            onExpand={onExpand}
            onNavigate={onNavigate}
            switchToHistory={switchToHistory}
            showLabels={showLabels}
            workspace={workspace}
          />
        </ActivePanelProvider>
      </harness.Wrapper>
    </MemoryRouter>,
  );

  return { ...result, onCollapse, onExpand };
}

describe('ExpandedPanel', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    harness = createBalanceTestHarness({ jotaiStore: getDefaultStore() });
  });
  afterEach(() => {
    cleanup();
    harness.client.clear();
    document.querySelector('base')?.remove();
  });

  it.each([true, false])('renders account usage when expanded=%s', async (expanded) => {
    renderPanel({ expanded });
    fireEvent.click(await screen.findByRole('button', { name: /^Usage/ }));
    const card = await screen.findByRole('dialog', { name: 'Account usage' });
    expect(await within(card).findByTestId('balance-value')).toHaveTextContent(
      '1,900,000 credits used',
    );
    expect(harness.getBalance).toHaveBeenCalledTimes(1);
  });

  describe('workspace navigation toggle', () => {
    it('puts the workspace toggle under the header ahead of new chat', () => {
      renderPanel({ workspace: true });
      const panel = screen.getByTestId('new-chat-button').closest('[data-sidebar-labels]');
      const buttons = panel?.querySelectorAll('button, a') ?? [];
      const order = Array.from(buttons).map((node) => node.getAttribute('data-testid'));
      expect(order.indexOf('workspace-navigation-toggle')).toBe(0);
      expect(order.indexOf('new-chat-button')).toBeGreaterThan(0);
      expect(screen.queryByTestId('close-sidebar-button')).not.toBeInTheDocument();
      expect(screen.queryByTestId('open-sidebar-button')).not.toBeInTheDocument();
    });

    it('disables rail transitions while animateLayout is false', () => {
      const { rerender } = render(
        <MemoryRouter>
          <harness.Wrapper>
            <ActivePanelProvider>
              <ExpandedPanel
                links={createLinks()}
                expanded={false}
                switchToHistory={true}
                showLabels={false}
                animateLayout={false}
              />
            </ActivePanelProvider>
          </harness.Wrapper>
        </MemoryRouter>,
      );

      const rail = screen.getByTestId('new-chat-button').closest('[data-sidebar-labels]');
      expect(rail).toHaveAttribute('data-sidebar-transition', 'none');

      rerender(
        <MemoryRouter>
          <harness.Wrapper>
            <ActivePanelProvider>
              <ExpandedPanel
                links={createLinks()}
                expanded={false}
                switchToHistory={true}
                showLabels={true}
                animateLayout={true}
              />
            </ActivePanelProvider>
          </harness.Wrapper>
        </MemoryRouter>,
      );
      expect(rail).not.toHaveAttribute('data-sidebar-transition');
    });
  });

  describe('sidebar toggle button', () => {
    it('keeps focus on the toggle when the labels flip and it changes place', () => {
      const props = {
        links: createLinks(),
        expanded: true,
        onCollapse: jest.fn(),
        onExpand: jest.fn(),
        switchToHistory: true,
      };
      const tree = (showLabels: boolean) => (
        <MemoryRouter>
          <harness.Wrapper>
            <ActivePanelProvider>
              <ExpandedPanel {...props} showLabels={showLabels} />
            </ActivePanelProvider>
          </harness.Wrapper>
        </MemoryRouter>
      );
      const { rerender } = render(tree(false));
      screen.getByTestId('close-sidebar-button').focus();
      rerender(tree(true));
      expect(screen.getByTestId('close-sidebar-button')).toHaveFocus();
    });

    it('collapses without forwarding the click event as an afterSlide callback', () => {
      const { onCollapse } = renderPanel({ expanded: true });
      fireEvent.click(screen.getByTestId('close-sidebar-button'));
      expect(onCollapse).toHaveBeenCalledTimes(1);
      expect(onCollapse).toHaveBeenCalledWith();
    });

    it('expands without forwarding the click event', () => {
      const { onExpand } = renderPanel({ expanded: false });
      fireEvent.click(screen.getByTestId('open-sidebar-button'));
      expect(onExpand).toHaveBeenCalledTimes(1);
      expect(onExpand).toHaveBeenCalledWith();
    });
  });

  describe.each([false, true])('navigation with showLabels=%s', (showLabels) => {
    it('keeps the same accessible actions and panel switching', () => {
      const { onCollapse } = renderPanel({ showLabels });
      const history = screen.getByRole('button', { name: 'com_ui_chats' });
      const prompts = screen.getByRole('button', { name: 'com_ui_prompts' });
      for (const button of [history, prompts, screen.getByTestId('new-chat-button')]) {
        expect(button.querySelector('[data-sidebar-navigation-label]')).toHaveAttribute(
          'aria-hidden',
          String(!showLabels),
        );
      }
      fireEvent.click(prompts);
      expect(prompts).toHaveAttribute('aria-pressed', 'true');
      expect(getDefaultStore().get(activePanelAtom)).toBe('prompts');
      fireEvent.click(prompts);
      expect(onCollapse).toHaveBeenCalledTimes(1);
    });

    it('keeps unavailable options disabled', () => {
      const links = createLinks();
      links[1].disabled = true;
      renderPanel({ showLabels, links });
      const prompts = screen.getByRole('button', { name: 'com_ui_prompts' });
      expect(prompts).toBeDisabled();
      fireEvent.click(prompts);
      expect(getDefaultStore().get(activePanelAtom)).toBe(DEFAULT_PANEL);
    });
  });

  describe('NavIconButton collapse toggle', () => {
    it('collapses sidebar when clicking the active icon while expanded', () => {
      const { onCollapse } = renderPanel({ expanded: true });
      const activeButton = screen.getByRole('button', { name: 'com_ui_chats' });
      fireEvent.click(activeButton);
      expect(onCollapse).toHaveBeenCalledTimes(1);
    });

    it('switches panel when clicking an inactive icon while expanded', () => {
      const { onCollapse } = renderPanel({ expanded: true });
      const inactiveButton = screen.getByRole('button', { name: 'com_ui_prompts' });
      fireEvent.click(inactiveButton);
      expect(onCollapse).not.toHaveBeenCalled();
      expect(getDefaultStore().get(activePanelAtom)).toBe('prompts');
    });

    it('expands sidebar when clicking any icon while collapsed', () => {
      const { onExpand } = renderPanel({ expanded: false });
      const activeButton = screen.getByRole('button', { name: 'com_ui_chats' });
      fireEvent.click(activeButton);
      expect(onExpand).toHaveBeenCalledTimes(1);
    });

    it('sets active panel and expands when clicking an inactive icon while collapsed', () => {
      const { onExpand } = renderPanel({ expanded: false });
      const inactiveButton = screen.getByRole('button', { name: 'com_ui_prompts' });
      fireEvent.click(inactiveButton);
      expect(onExpand).toHaveBeenCalledTimes(1);
      expect(getDefaultStore().get(activePanelAtom)).toBe('prompts');
    });

    it('notifies mobile navigation after a route link is selected', () => {
      const onClick = jest.fn();
      const onNavigate = jest.fn();
      const links = [
        ...createLinks(),
        {
          title: 'com_insights_navigation' as const,
          icon: NotebookPen,
          id: 'insights',
          onClick,
        },
      ];

      renderPanel({ links, onNavigate });
      fireEvent.click(screen.getByRole('button', { name: 'com_insights_navigation' }));

      expect(onClick).toHaveBeenCalledTimes(1);
      expect(onNavigate).toHaveBeenCalledTimes(1);
    });

    it('marks only the current panel pressed and paints it with the navigation roles', () => {
      renderPanel({ expanded: true });
      const active = screen.getByRole('button', { name: 'com_ui_chats' });
      const idle = screen.getByRole('button', { name: 'com_ui_prompts' });

      expect(active).toHaveAttribute('aria-pressed', 'true');
      expect(idle).toHaveAttribute('aria-pressed', 'false');
      for (const button of [active, idle]) {
        expect(button).toHaveClass(
          'hover:bg-surface-nav-hover',
          'aria-pressed:bg-surface-nav-selected',
        );
        expect(button).not.toHaveClass('bg-surface-active-alt');
      }

      fireEvent.click(idle);
      expect(idle).toHaveAttribute('aria-pressed', 'true');
      expect(active).toHaveAttribute('aria-pressed', 'false');
    });

    describe('on a page beside a panel', () => {
      const createArtifactLinks = (onClick = jest.fn()): NavLink[] => [
        ...createLinks(),
        {
          title: 'com_ui_exhibits' as const,
          icon: NotebookPen,
          id: 'artifacts',
          navigates: true,
          onClick,
        },
      ];

      it.each(['/workspace/artifacts', '/a/6931f0c2'])(
        'marks Artifacts instead of the panel left open beside it on %s',
        (route) => {
          renderPanel({ route, links: createArtifactLinks() });

          expect(screen.getByTestId('nav-panel-artifacts')).toHaveAttribute('aria-pressed', 'true');
          expect(screen.getByTestId(`nav-panel-${DEFAULT_PANEL}`)).toHaveAttribute(
            'aria-pressed',
            'false',
          );
        },
      );

      it.each([
        ['/workspace/projects', 'projects'],
        ['/workspace/projects/6931f0c2', 'projects'],
        ['/workspace/automations/activity', 'automations'],
        ['/workspace/automations/activity?schedule=new', 'automations'],
        ['/workspace/automations/activity?subscription=new', 'automations'],
        ['/skills/new', 'skills'],
        ['/prompts/new', 'prompts'],
      ])('marks the page instead of the panel left open beside it on %s', (route, id) => {
        const [chats, artifacts] = createArtifactLinks();
        renderPanel({ route, links: [chats, { ...artifacts, id }] });

        expect(screen.getByTestId(`nav-panel-${id}`)).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByTestId(`nav-panel-${DEFAULT_PANEL}`)).toHaveAttribute(
          'aria-pressed',
          'false',
        );
      });

      it('still folds the open panel away from its own entry', () => {
        const { onCollapse } = renderPanel({
          route: '/workspace/artifacts',
          links: createArtifactLinks(),
        });

        fireEvent.click(screen.getByTestId(`nav-panel-${DEFAULT_PANEL}`));

        expect(onCollapse).toHaveBeenCalledTimes(1);
      });

      it('keeps the open panel marked when the rail has no Artifacts entry', () => {
        renderPanel({ route: '/a/6931f0c2' });

        expect(screen.getByTestId(`nav-panel-${DEFAULT_PANEL}`)).toHaveAttribute(
          'aria-pressed',
          'true',
        );
      });
    });

    it('hovers the sidebar toggle and new chat link in the navigation role', () => {
      renderPanel({ expanded: true });

      expect(screen.getByTestId('close-sidebar-button')).toHaveClass('hover:bg-surface-nav-hover');
      expect(screen.getByTestId('new-chat-button')).toHaveClass('hover:bg-surface-nav-hover');
      expect(screen.getByTestId('new-chat-button')).not.toHaveClass('hover:bg-surface-hover');
    });
  });

  describe('section switch beside an unsaved editor', () => {
    const asked: Array<() => void> = [];
    const ask = (go: () => void) => {
      asked.push(go);
    };

    function Editor({ panel }: { panel: boolean }) {
      useRegisterLeaveGuard(true, ask, { panel });
      return null;
    }

    const openPrompts = (panel: boolean) => {
      asked.length = 0;
      render(<Editor panel={panel} />);
      const view = renderPanel({ expanded: false });
      fireEvent.click(screen.getByTestId('nav-panel-prompts'));
      return view;
    };

    it('asks an editor in the open section before the switch unmounts it', () => {
      const { onExpand } = openPrompts(true);
      expect(asked).toHaveLength(1);
      expect(getDefaultStore().get(activePanelAtom)).toBe(DEFAULT_PANEL);
      expect(onExpand).not.toHaveBeenCalled();

      act(() => asked[0]());
      expect(getDefaultStore().get(activePanelAtom)).toBe('prompts');
      expect(onExpand).toHaveBeenCalledTimes(1);
    });

    it('does not ask an editor on the page, which the switch leaves open', () => {
      openPrompts(false);
      expect(asked).toHaveLength(0);
      expect(getDefaultStore().get(activePanelAtom)).toBe('prompts');
    });
  });

  describe('NewChatButton panel switch', () => {
    it('switches to chat history panel on new chat click when setting is enabled', () => {
      renderPanel({ expanded: true, initialPanel: 'prompts' });

      const newChatLink = screen.getByTestId('new-chat-button');
      fireEvent.click(newChatLink);

      expect(mockNewConversation).toHaveBeenCalledTimes(1);
      expect(getDefaultStore().get(activePanelAtom)).toBe(DEFAULT_PANEL);
    });

    it('asks an editor with unsaved edits before a new chat leaves it', () => {
      const asked: Array<() => void> = [];
      getDefaultStore().set(leaveGuardAtom, () => (go: () => void) => asked.push(go));
      try {
        renderPanel({ expanded: true, initialPanel: 'prompts' });
        fireEvent.click(screen.getByTestId('new-chat-button'));
        expect(mockNewConversation).not.toHaveBeenCalled();
        expect(asked).toHaveLength(1);
        act(() => asked[0]());
        expect(mockNewConversation).toHaveBeenCalledTimes(1);
      } finally {
        act(() => {
          getDefaultStore().set(leaveGuardAtom, null);
        });
      }
    });

    /** A new tab follows the href, not the router, so a bare `/c/new` leaves a sub-path deployment. */
    it('keeps the deployment base path in the href', () => {
      const base = document.createElement('base');
      base.setAttribute('href', '/chat/');
      document.head.appendChild(base);

      renderPanel({ expanded: true });

      expect(screen.getByTestId('new-chat-button')).toHaveAttribute('href', '/chat/c/new');
    });

    it('does not switch panel on new chat click when setting is disabled', () => {
      renderPanel({
        expanded: true,
        initialPanel: 'prompts',
        switchToHistory: false,
      });

      const newChatLink = screen.getByTestId('new-chat-button');
      fireEvent.click(newChatLink);

      expect(mockNewConversation).toHaveBeenCalledTimes(1);
      expect(getDefaultStore().get(activePanelAtom)).toBe('prompts');
    });
  });

  describe('loading stability and footer layout', () => {
    it('holds capability-gated rail links while initial session queries are pending, then commits them together', async () => {
      let resolveRole!: (value: unknown) => void;
      const rolePromise = harness.client.fetchQuery(
        [QueryKeys.roles, SystemRoles.ADMIN],
        () => new Promise((resolve) => (resolveRole = resolve)),
      );

      let authValue: TAuthContext = {
        user: { id: 'u1', role: SystemRoles.ADMIN } as TUser,
        token: 'tok',
        isAuthenticated: true,
        roles: {},
      } as unknown as TAuthContext;

      const links: NavLink[] = [
        ...createLinks(),
        { title: 'com_ui_mcp_servers' as const, icon: NotebookPen, id: 'mcp-builder' },
        { title: 'com_insights_navigation' as const, icon: NotebookPen, id: 'insights' },
      ];

      const renderWithAuth = () => (
        <harness.Wrapper>
          <AuthContext.Provider value={authValue}>
            <MemoryRouter initialEntries={['/workspace/insights']}>
              <ActivePanelProvider>
                <ExpandedPanel
                  links={links}
                  expanded={true}
                  onCollapse={jest.fn()}
                  onExpand={jest.fn()}
                  switchToHistory={true}
                />
              </ActivePanelProvider>
            </MemoryRouter>
          </AuthContext.Provider>
        </harness.Wrapper>
      );

      const { rerender } = render(renderWithAuth());

      expect(screen.getByTestId('close-sidebar-button')).toBeInTheDocument();
      expect(screen.getByTestId('new-chat-button')).toBeInTheDocument();
      expect(screen.getByTestId('sidebar-rail-loading')).toHaveAttribute('aria-busy', 'true');
      expect(screen.queryByTestId('nav-panel-conversations')).not.toBeInTheDocument();
      expect(screen.queryByTestId('nav-panel-insights')).not.toBeInTheDocument();

      resolveRole(roleDefaults[SystemRoles.ADMIN]);
      await rolePromise;

      authValue = {
        ...authValue,
        roles: { [SystemRoles.ADMIN]: roleDefaults[SystemRoles.ADMIN] },
      } as unknown as TAuthContext;
      rerender(renderWithAuth());

      await waitFor(() => {
        expect(screen.queryByTestId('sidebar-rail-loading')).not.toBeInTheDocument();
        expect(screen.getByTestId('nav-panel-conversations')).toBeInTheDocument();
        expect(screen.getByTestId('nav-panel-prompts')).toBeInTheDocument();
        expect(screen.getByTestId('nav-panel-mcp-builder')).toBeInTheDocument();
        expect(screen.getByTestId('nav-panel-insights')).toBeInTheDocument();
      });
    });

    it('keeps Credits and AccountSettings as sibling flex items rather than inside a shared mt-auto wrapper', async () => {
      renderPanel({ expanded: true });
      const accountSettings = await screen.findByTestId('account-settings');
      const accountWrapper = accountSettings.parentElement;
      expect(accountWrapper).toHaveClass('shrink-0');
      expect(accountWrapper).not.toHaveClass('mt-auto');
      expect(accountWrapper?.previousElementSibling).toHaveClass('shrink-0', 'empty:hidden');
    });

    it('announces waiting chats on the Chats rail entry only when the chat list is hidden', () => {
      harness.client.setQueryData([QueryKeys.activeJobs], {
        activeJobIds: ['chat-1'],
        waitingJobIds: ['chat-1'],
      });

      const collapsed = renderPanel({ expanded: false });
      expect(screen.getByTestId(`nav-panel-${DEFAULT_PANEL}`)).toHaveAccessibleName(
        'com_ui_chats, com_a11y_chats_waiting_section',
      );
      collapsed.unmount();

      const expandedView = renderPanel({ expanded: true, initialPanel: DEFAULT_PANEL });
      expect(screen.getByTestId(`nav-panel-${DEFAULT_PANEL}`)).toHaveAccessibleName('com_ui_chats');
      expandedView.unmount();

      renderPanel({
        expanded: false,
        workspace: true,
        route: `/workspace/${DEFAULT_PANEL}`,
      });
      expect(screen.getByTestId(`nav-panel-${DEFAULT_PANEL}`)).toHaveAccessibleName('com_ui_chats');
    });
  });
});
