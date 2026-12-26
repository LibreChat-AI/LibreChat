import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { ChatContext } from '~/Providers/ChatContext';
import EventNotice from '../EventNotice';

let mockState = 'missing';
let mockLatest: string | null = 'reply';
let mockCreate = true;
const mockAsk = jest.fn();
const mockGrant = jest.fn();

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => mockCreate,
}));
jest.mock('../useEventsOffered', () => ({ __esModule: true, default: () => true }));
jest.mock('~/Providers/ChatContext', () => {
  const { createContext, useContext } = jest.requireActual<typeof import('react')>('react');
  const ChatContext = createContext<object | null>({
    ask: (...args: unknown[]) => mockAsk(...args),
    isSubmitting: false,
    get latestMessageId() {
      return mockLatest;
    },
    getMessages: () => [
      { messageId: 'event', parentMessageId: null },
      { messageId: 'reply', parentMessageId: 'event' },
      { messageId: 'later', parentMessageId: 'reply' },
    ],
  });
  return { ChatContext, useChatContext: () => useContext(ChatContext) };
});
jest.mock('~/data-provider/Events', () => ({
  useEventSubscriptions: () => ({ data: [{ id: 'sub_1', connection: 'c1', events: [] }] }),
  useEventConnections: () => ({ data: [] }),
  useEventGrant: (id: string) => {
    mockGrant(id);
    return { data: { state: mockState, targets: [], tools: { offered: ['bash'] } } };
  },
}));
jest.mock('~/components/SidePanel/Agents/Events/EventGrant', () => ({
  __esModule: true,
  default: ({ onOpenChange }: { onOpenChange: (open: boolean) => void }) => (
    <div role="dialog">
      <button aria-label="close" onClick={() => onOpenChange(false)} />
    </div>
  ),
}));

const show = () => render(<EventNotice subscription="sub_1" agentId="agent_1" messageId="event" />);

beforeEach(() => {
  jest.clearAllMocks();
  mockState = 'missing';
  mockLatest = 'reply';
  mockCreate = true;
});

it('offers the tool choice in place, then to go on with the event', async () => {
  const view = show();
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_events_notice_no_tools');
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_notice_choose' }));
  expect(screen.getByRole('dialog')).toBeInTheDocument();

  mockState = 'active';
  await userEvent.click(screen.getByRole('button', { name: 'close' }));
  view.rerender(<EventNotice subscription="sub_1" agentId="agent_1" messageId="event" />);
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_events_notice_allowed');
  expect(mockAsk).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_notice_continue' }));
  // Nothing of the composer goes with it: empty overrides leave the draft's context where it is.
  expect(mockAsk).toHaveBeenCalledWith(
    { text: 'com_ui_events_notice_continue_text' },
    { overrideFiles: [], overrideQuotes: [], overrideManualSkills: [], overrideReasoning: null },
  );
});

it('names access that ended as such, and still offers the choice', () => {
  mockState = 'expired';
  show();
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_events_grant_expired');
  expect(screen.getByRole('status')).not.toHaveTextContent('com_ui_events_notice_no_tools');
  expect(screen.getByRole('button', { name: 'com_ui_events_notice_choose' })).toBeInTheDocument();
});

it('says nothing when the runs may use tools', () => {
  mockState = 'active';
  expect(show().container).toBeEmptyDOMElement();
});

it('leaves an older event turn alone and asks nothing about it', () => {
  mockLatest = 'later';
  expect(show().container).toBeEmptyDOMElement();
  expect(mockGrant).not.toHaveBeenCalled();
});

it('offers no choice to someone who may not make it', () => {
  mockCreate = false;
  show();
  expect(screen.getByRole('status')).toBeInTheDocument();
  expect(screen.queryByRole('button')).toBeNull();
});

it('says nothing where there is no live chat, as in a shared one', () => {
  const { container } = render(
    <ChatContext.Provider value={null}>
      <EventNotice subscription="sub_1" agentId="agent_1" messageId="event" />
    </ChatContext.Provider>,
  );
  expect(container).toBeEmptyDOMElement();
  expect(mockGrant).not.toHaveBeenCalled();
});
