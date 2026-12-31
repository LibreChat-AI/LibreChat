import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { QueryKeys } from 'librechat-data-provider';
import { render, screen } from '@testing-library/react';
import { MessageRender } from '@librechat/chat/components';
import { StreamHostProvider } from '@librechat/chat/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TMessage } from 'librechat-data-provider';
import type { TMessageChatContext } from '~/common';
import { ShareMessagesProvider } from '~/components/Share/ShareMessagesProvider';
import '~/Providers/MessagePartsHostContext';
import '~/Providers/MessagesHostContext';
import { appStreamHost } from '~/Providers/StreamHostContext';

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useLocalize: () => (key: string) => key,
}));
/** A row's body is the chat package's; this stands in for its module. */
jest.mock('@librechat/chat/dist/components/messages/MessageBody.cjs', () => ({
  ...jest.requireActual('@librechat/chat/dist/components/messages/MessageBody.cjs'),
  renderMessageBody: () => <div data-testid="message-content" />,
}));
jest.mock('@librechat/chat/components', () => ({
  ...jest.requireActual('@librechat/chat/components'),
  HoverButtons: () => null,
}));
/** The way to the subscription reads the app's queries; this records what the row hands it. */
jest.mock('~/components/Chat/Messages/Content/EventSubscription', () => ({
  __esModule: true,
  default: ({ subscription, agentId }: { subscription: string; agentId?: string | null }) => (
    <span data-testid="event-subscription" data-subscription={subscription} data-agent={agentId} />
  ),
}));

const chatContext = {
  latestMessageId: 'turn',
  conversation: { conversationId: 'conversation-1', endpoint: 'agents', agent_id: 'agent_1' },
} as unknown as TMessageChatContext;

const PROMPT = 'Say briefly what changed on this pull request.';

function renderMessage(overrides: Partial<TMessage>) {
  const queryClient = new QueryClient();
  queryClient.setQueryData([QueryKeys.endpoints], {});
  const message = {
    messageId: 'turn',
    parentMessageId: '00000000-0000-0000-0000-000000000000',
    conversationId: 'conversation-1',
    isCreatedByUser: true,
    text: PROMPT,
    ...overrides,
  } as TMessage;
  return render(
    <QueryClientProvider client={queryClient}>
      <RecoilRoot>
        <MemoryRouter>
          <ShareMessagesProvider messages={[]}>
            <StreamHostProvider host={appStreamHost}>
              <MessageRender message={message} chatContext={chatContext} currentEditId={null} />
            </StreamHostProvider>
          </ShareMessagesProvider>
        </MemoryRouter>
      </RecoilRoot>
    </QueryClientProvider>,
  );
}

const trigger: TMessage['trigger'] = {
  event: { type: 'github.check_suite.completed', occurredAt: '2026-12-01T14:19:47.000Z' },
  subject: { kind: 'subscription', id: 'sub_1' },
  detail: {
    repo: 'acme/widgets',
    number: 1,
    actor: 'octocat',
    url: 'https://github.com/acme/widgets/pull/1',
    state: 'success',
  },
};

describe('MessageRender for a turn an event started', () => {
  it('draws the event under a system heading instead of a message the reader sent', () => {
    const { container } = renderMessage({ trigger });
    expect(screen.getByRole('heading', { name: /com_ui_events_turn/ })).toBeInTheDocument();
    expect(container.querySelector('[data-system-turn]')).not.toBeNull();
    expect(container.querySelector('.user-turn')).toBeNull();
    expect(screen.getByTestId('event-turn')).toBeInTheDocument();
    expect(screen.queryByTestId('message-content')).toBeNull();
    expect(screen.queryByText(PROMPT)).toBeNull();
  });

  it("hands the way to the subscription the turn's subscription and the conversation's agent", () => {
    renderMessage({ trigger });
    const slot = screen.getByTestId('event-subscription');
    expect(slot).toHaveAttribute('data-subscription', 'sub_1');
    expect(slot).toHaveAttribute('data-agent', 'agent_1');
  });

  it('draws an event about no item, such as a webhook delivery, the same way', () => {
    renderMessage({
      trigger: {
        event: { type: 'webhook.received', occurredAt: '2026-12-01T14:19:47.000Z' },
        subject: { kind: 'subscription', id: 'sub_2' },
        notice: { kind: 'invoice.paid' },
      },
    });
    expect(screen.getByTestId('event-turn')).toBeInTheDocument();
    expect(screen.getByTestId('event-subscription')).toHaveAttribute('data-subscription', 'sub_2');
    expect(screen.queryByTestId('message-content')).toBeNull();
  });

  it('keeps a message the reader sent as their own, with no event card', () => {
    const { container } = renderMessage({ text: 'hi' });
    expect(screen.getByTestId('message-content')).toBeInTheDocument();
    expect(container.querySelector('.user-turn')).not.toBeNull();
    expect(screen.queryByTestId('event-turn')).toBeNull();
    expect(screen.queryByRole('heading', { name: /com_ui_events_turn/ })).toBeNull();
  });

  it('keeps a turn a schedule started as a message, since only a subscription draws an event', () => {
    renderMessage({
      trigger: {
        event: { type: 'schedule.occurrence', occurredAt: '2026-12-01T14:00:00.000Z' },
        subject: { kind: 'schedule', id: 'sch_1' },
      },
    });
    expect(screen.getByTestId('message-content')).toBeInTheDocument();
    expect(screen.queryByTestId('event-turn')).toBeNull();
  });
});
