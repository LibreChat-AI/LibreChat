import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { ChatContext } from '~/Providers/ChatContext';
import EventNotice from '../EventNotice';

let mockState = 'missing';
let mockLatest: string | null = 'reply';
let mockCreate = true;
const mockAsk = jest.fn();
const mockGrant = jest.fn();
const mockConfirm = jest.fn();
const mockAllow = jest.fn();
let mockWatch: object | undefined;
let mockKey: string | undefined;
let mockAllowed: string[] = [];

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: object) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
  useHasAccess: () => mockCreate,
}));
jest.mock('~/Providers/AgentsMapContext', () => ({
  useAgentsMapContext: () => ({ agent_1: { name: 'Lia' } }),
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
      {
        messageId: 'event',
        parentMessageId: null,
        isCreatedByUser: true,
        trigger: {
          event: { type: 'github.issue_comment.created', occurredAt: '2026-01-01T00:00:00.000Z' },
          subject: { kind: 'subscription', id: 'sub_1' },
          detail: { repo: 'acme/widget', number: 42, actor: 'octocat', key: mockKey },
        },
      },
      { messageId: 'reply', parentMessageId: 'event' },
      { messageId: 'later', parentMessageId: 'reply' },
    ],
  });
  return { ChatContext, useChatContext: () => useContext(ChatContext) };
});
jest.mock('~/data-provider/Events', () => ({
  useEventSubscriptions: () => ({
    data: [
      {
        id: 'sub_1',
        agentId: 'agent_1',
        connection: 'c1',
        events: [],
        actors: 'write',
        bots: false,
      },
    ],
  }),
  useEventConnections: () => ({ data: [] }),
  useEventGrant: (id: string) => {
    mockGrant(id);
    return {
      data: {
        state: mockState,
        targets: [],
        revision: 'r1',
        expiresAtMs: null,
        tools: { offered: ['bash', 'web_search'], allowed: mockAllowed },
        offer: { digest: 'digest', maxLifetimeHours: 168 },
      },
    };
  },
  useEventWatches: () => ({ data: mockWatch ? [mockWatch] : [] }),
  useAllowWatch: () => ({ mutate: mockAllow }),
  useEventGrantMutations: () => ({ confirm: { mutate: mockConfirm } }),
}));
jest.mock('~/components/SidePanel/Agents/Events/EventGrant', () => ({
  __esModule: true,
  default: ({
    fromChat,
    onOpenChange,
  }: {
    fromChat?: boolean;
    onOpenChange: (open: boolean) => void;
  }) => (
    <div role="dialog">
      {String(fromChat)}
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
  mockWatch = undefined;
  mockKey = undefined;
  mockAllowed = [];
});

it('offers the tool choice in place, then to go on with the event', async () => {
  const view = show();
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_events_notice_no_tools');
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_notice_choose' }));
  expect(screen.getByRole('dialog')).toHaveTextContent('true');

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

describe('on an item the agent asked tools for', () => {
  const asked = (overrides: object = {}) => ({
    id: 'watch_1',
    subscription: 'sub_1',
    label: 'acme/widget#42',
    bots: true,
    needs: { tools: ['bash', 'web_search'], why: 'To fix findings' },
    expiresAt: new Date(Date.now() + 48 * 3_600_000 - 60_000).toISOString(),
    ...overrides,
  });

  it.each(['missing', 'expired'])(
    'allows just those in the chat when access is %s',
    async (state) => {
      mockState = state;
      mockWatch = asked();
      show();
      const notice = screen.getByRole('status');
      expect(notice).toHaveTextContent('com_ui_follow_why:To fix findings,Lia');
      expect(notice).toHaveTextContent('com_ui_access_until');
      expect(notice).not.toHaveTextContent('com_ui_schedule_consent_deadline');
      expect(notice).toHaveTextContent('bash');
      expect(notice).toHaveTextContent('com_ui_access_who');
      expect(mockConfirm).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_notice_allow:2' }));
      expect(mockConfirm).toHaveBeenCalledWith({
        offerDigest: 'digest',
        expectedRevision: 'r1',
        lifetimeHours: 48,
        allow: {},
        tools: ['bash', 'web_search'],
      });
    },
  );

  it('adds what is missing where the access is too small, then offers to go on', async () => {
    mockState = 'active';
    mockAllowed = ['web_search'];
    mockWatch = asked();
    const view = show();
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_events_notice_short');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_notice_allow:1' }));
    expect(mockConfirm).toHaveBeenCalledWith(
      expect.objectContaining({ tools: ['web_search', 'bash'] }),
    );
    mockAllowed = ['bash', 'web_search'];
    view.rerender(<EventNotice subscription="sub_1" agentId="agent_1" messageId="event" />);
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_notice_continue' }));
    expect(mockAsk).toHaveBeenCalled();
  });

  it('knows an item by its key once its repository has another name', () => {
    mockState = 'active';
    mockKey = 'github:pr:7#42';
    mockWatch = asked({
      needs: undefined,
      tools: false,
      item: 'github:pr:7#42',
      label: 'acme/old-name#42',
    });
    show();
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_events_notice_without');
  });

  it('leaves an item without tools until its person says otherwise', async () => {
    mockState = 'active';
    mockAllowed = ['web_search'];
    mockWatch = asked({ needs: undefined, tools: false });
    show();
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_events_notice_without');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_notice_use' }));
    expect(mockAllow).toHaveBeenCalledWith('watch_1');
    expect(mockConfirm).not.toHaveBeenCalled();
  });
});
