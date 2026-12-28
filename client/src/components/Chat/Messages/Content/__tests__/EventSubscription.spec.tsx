import React from 'react';
import { createStore, Provider } from 'jotai';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { Subscription } from 'librechat-data-provider';
import { automationsTargetAtom } from '~/components/Automations/state';
import { playgroundSession } from '~/components/Chat/Playground/state';
import { sidebarPresentationAtom } from '~/store/sidebarPresentation';
import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import { appMessagesHost } from '~/Providers/MessagesHostContext';
import { activePanelAtom } from '~/Providers/ActivePanelContext';

const mockFork = jest.fn();
let mockAccess = true;
let mockEventsEnabled = true;
const mockSetSidebarOpen = jest.fn();

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => mockAccess,
  useNavigateToConvo: () => ({ navigateToConvo: jest.fn() }),
}));
jest.mock('~/data-provider', () => ({
  useForkConvoMutation: () => ({ mutate: mockFork }),
  useGetEndpointsQuery: () => ({ data: {} }),
  useGetStartupConfig: () => ({
    data: { agentEventsEnabled: mockEventsEnabled },
  }),
}));
const mockNavigate = jest.fn();
jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate,
}));
jest.mock('~/hooks/Nav/useSidebarToggle', () => ({
  __esModule: true,
  default: () => ({ setSidebarOpen: mockSetSidebarOpen, toggleSidebar: jest.fn() }),
}));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getAgentEventSubscriptions: jest.fn(),
  },
}));

const service = dataService as jest.Mocked<typeof dataService>;

const subscription = { id: 'sub_1', agentId: 'agent_1' } as Subscription;

function renderLink(agentId: string | null = 'agent_1', workspace = false) {
  const store = createStore();
  store.set(sidebarPresentationAtom, workspace ? 'workspace' : 'panel');
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  render(
    <Provider store={store}>
      <QueryClientProvider client={client}>
        <span data-testid="line">
          {appMessagesHost.renderEventSubscription?.({ subscription: 'sub_1', agentId })}
        </span>
      </QueryClientProvider>
    </Provider>,
  );
  return store;
}

beforeEach(() => {
  localStorage.clear();
  mockAccess = true;
  mockEventsEnabled = true;
  mockSetSidebarOpen.mockReset();
  mockNavigate.mockReset();
  service.getAgentEventSubscriptions.mockReset();
  service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [subscription] });
});

describe('EventSubscription', () => {
  it('opens the Automations side panel directly to the subscription', async () => {
    const store = renderLink();
    const button = await screen.findByRole('button', {
      name: 'com_ui_events_open_subscription_label',
    });
    expect(button).toHaveTextContent('com_ui_events_open_subscription');
    expect(service.getAgentEventSubscriptions).toHaveBeenCalledWith('agent_1');

    const fork = renderHook(appMessagesHost.useForkConversation, {
      wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
    });
    act(() => {
      store.set(playgroundSession, { conversationId: 'event-chat', saving: true });
    });
    const request = { conversationId: 'event-chat', messageId: 'event-turn' };
    const callbacks = { onSuccess: jest.fn(), onError: jest.fn() };
    fork.result.current?.(request, callbacks);
    expect(mockFork).not.toHaveBeenCalled();
    act(() => {
      store.set(playgroundSession, null);
    });
    fork.result.current?.(request, callbacks);
    expect(mockFork).toHaveBeenCalledWith(request);

    await userEvent.click(button);
    expect(store.get(automationsTargetAtom)).toEqual({
      kind: 'event',
      id: 'sub_1',
      agentId: 'agent_1',
    });
    expect(store.get(activePanelAtom)).toBe('automations');
    expect(mockSetSidebarOpen).toHaveBeenCalledWith(true);
  });

  it('opens the full-page event editor in workspace mode', async () => {
    renderLink('agent_1', true);
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_events_open_subscription_label' }),
    );
    expect(mockNavigate).toHaveBeenCalledWith('/workspace/automations/activity?subscription=sub_1');
    expect(mockSetSidebarOpen).not.toHaveBeenCalled();
  });

  it('says the subscription is gone once the list no longer has it, and offers no way to it', async () => {
    service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [] });
    renderLink();
    expect(await screen.findByText('com_ui_events_subscription_deleted')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows nothing while the list is read, or when it cannot be read', async () => {
    let fail: (error: Error) => void = () => undefined;
    service.getAgentEventSubscriptions.mockReturnValue(
      new Promise((_, reject) => {
        fail = reject;
      }),
    );
    renderLink();
    expect(screen.getByTestId('line')).toBeEmptyDOMElement();
    fail(new Error('down'));
    await waitFor(() => expect(service.getAgentEventSubscriptions).toHaveBeenCalled());
    expect(screen.getByTestId('line')).toBeEmptyDOMElement();
  });

  it.each([
    ['the reader lacks access', () => (mockAccess = false)],
    ['agent events are turned off', () => (mockEventsEnabled = false)],
  ])('offers nothing and reads nothing when %s', async (_, arrange) => {
    arrange();
    renderLink();
    await waitFor(() => expect(screen.getByTestId('line')).toBeEmptyDOMElement());
    expect(service.getAgentEventSubscriptions).not.toHaveBeenCalled();
  });

  it('offers nothing in a conversation without an agent', () => {
    renderLink(null);
    expect(screen.getByTestId('line')).toBeEmptyDOMElement();
    expect(service.getAgentEventSubscriptions).not.toHaveBeenCalled();
  });

  it('asks an active leave guard before replacing a dirty Automations editor', async () => {
    const store = renderLink();
    const asked: Array<() => void> = [];
    const guard = jest.fn((proceed: () => void) => {
      asked.push(proceed);
    });
    act(() => {
      store.set(leaveGuardAtom, () => guard);
    });

    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_events_open_subscription_label' }),
    );
    expect(guard).toHaveBeenCalledTimes(1);
    expect(asked).toHaveLength(1);
    expect(store.get(automationsTargetAtom)).toBeNull();
    expect(store.get(activePanelAtom)).not.toBe('automations');
    expect(mockSetSidebarOpen).not.toHaveBeenCalled();

    act(() => {
      asked[0]();
    });
    expect(store.get(automationsTargetAtom)).toEqual({
      kind: 'event',
      id: 'sub_1',
      agentId: 'agent_1',
    });
    expect(store.get(activePanelAtom)).toBe('automations');
    expect(mockSetSidebarOpen).toHaveBeenCalledWith(true);
  });
});
