import React from 'react';
import { createStore, Provider } from 'jotai';
import userEvent from '@testing-library/user-event';
import { dataService, EModelEndpoint } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, renderHook, screen, waitFor } from '@testing-library/react';
import type { Subscription } from 'librechat-data-provider';
import { eventsFocusAtom } from '~/components/SidePanel/Agents/Events/focus';
import { playgroundSession } from '~/components/Chat/Playground/state';
import { sidebarPresentationAtom } from '~/store/sidebarPresentation';
import { appMessagesHost } from '~/Providers/MessagesHostContext';
import { activePanelAtom } from '~/Providers/ActivePanelContext';

const mockFork = jest.fn();
let mockAccess = true;
let mockEndpoints: Record<string, unknown> | undefined = { [EModelEndpoint.agents]: {} };
const mockSetSidebarOpen = jest.fn();

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => mockAccess,
  useNavigateToConvo: () => ({ navigateToConvo: jest.fn() }),
}));
jest.mock('~/data-provider', () => ({
  useForkConvoMutation: () => ({ mutate: mockFork }),
  useGetEndpointsQuery: () => ({ data: mockEndpoints }),
  useGetStartupConfig: () => ({ data: undefined }),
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
  if (workspace) {
    store.set(sidebarPresentationAtom, 'workspace');
  }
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
  mockAccess = true;
  mockEndpoints = { [EModelEndpoint.agents]: {} };
  mockSetSidebarOpen.mockReset();
  mockNavigate.mockReset();
  service.getAgentEventSubscriptions.mockReset();
  service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [subscription] });
});

describe('EventSubscription', () => {
  it("opens the agent builder on the conversation's agent with the subscription in view", async () => {
    const store = renderLink();
    const button = await screen.findByRole('button', {
      name: 'com_ui_events_open_subscription_label',
    });
    expect(button).toHaveTextContent('com_ui_events_open_subscription');
    expect(service.getAgentEventSubscriptions).toHaveBeenCalledWith('agent_1');
    const fork = renderHook(appMessagesHost.useForkConversation, {
      wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
    });
    store.set(playgroundSession, { conversationId: 'event-chat', saving: true });
    const request = { conversationId: 'event-chat', messageId: 'event-turn' };
    const callbacks = { onSuccess: jest.fn(), onError: jest.fn() };
    fork.result.current?.(request, callbacks);
    expect(mockFork).not.toHaveBeenCalled();
    store.set(playgroundSession, null);
    fork.result.current?.(request, callbacks);
    expect(mockFork).toHaveBeenCalledWith(request);
    await userEvent.click(button);
    expect(store.get(eventsFocusAtom)).toEqual({ agentId: 'agent_1', subscription: 'sub_1' });
    expect(store.get(activePanelAtom)).toBe(EModelEndpoint.agents);
    expect(mockSetSidebarOpen).toHaveBeenCalledWith(true);
  });

  it('opens the agent page with the subscription in view in the workspace', async () => {
    const store = renderLink('agent_1', true);
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_events_open_subscription_label' }),
    );
    expect(store.get(eventsFocusAtom)).toEqual({ agentId: 'agent_1', subscription: 'sub_1' });
    expect(mockNavigate).toHaveBeenCalledWith('/workspace/agents?agent=agent_1');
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
    ['the builder is turned off', () => (mockEndpoints = { agents: { disableBuilder: true } })],
    ['the agents endpoint is not offered', () => (mockEndpoints = {})],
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
});
