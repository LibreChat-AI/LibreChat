import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import ScheduleNotice from '../ScheduleNotice';

let mockView: object;
let mockSchedule: object;
let mockLatest = 'reply';
let mockCreate = true;
const mockAsk = jest.fn();
const mockConfirm = jest.fn();

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: object) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
  useHasAccess: () => mockCreate,
}));
jest.mock('~/Providers/AgentsMapContext', () => ({
  useAgentsMapContext: () => ({ agent_1: { name: 'Lia' } }),
}));
jest.mock('~/Providers/ChatContext', () => {
  const { createContext, useContext } = jest.requireActual<typeof import('react')>('react');
  const ChatContext = createContext<object | null>({
    ask: (...args: unknown[]) => mockAsk(...args),
    isSubmitting: false,
    get latestMessageId() {
      return mockLatest;
    },
    getMessages: () => [
      { messageId: 'run', parentMessageId: null },
      { messageId: 'reply', parentMessageId: 'run' },
      { messageId: 'later', parentMessageId: 'reply' },
    ],
  });
  return { ChatContext, useChatContext: () => useContext(ChatContext) };
});
jest.mock('~/data-provider', () => ({
  useSchedulesQuery: () => ({ data: { schedules: [mockSchedule] } }),
}));
jest.mock('~/data-provider/Schedules/consent', () => ({
  useScheduleMCPConsent: () => ({ data: mockView }),
  useScheduleMCPConsentMutations: () => ({ confirm: { mutate: mockConfirm } }),
}));
jest.mock('~/components/SidePanel/Schedules/Consent', () => ({
  __esModule: true,
  default: ({ fromChat }: { fromChat?: boolean }) => <div role="dialog">{String(fromChat)}</div>,
}));

const view = (overrides: object = {}) => ({
  state: 'missing',
  required: true,
  revision: null,
  expiresAtMs: null,
  targets: [],
  allowed: {},
  tools: { offered: ['bash', 'web_search'], allowed: [] },
  offer: { digest: 'digest', maxLifetimeHours: 168 },
  ...overrides,
});
const active = (allowed: string[]) =>
  view({
    state: 'active',
    revision: 'r1',
    expiresAtMs: Date.now() + 3_600_000,
    tools: { offered: ['bash', 'web_search'], allowed },
  });
const schedule = (overrides: object = {}) => ({
  id: 'sched_1',
  name: 'Check',
  agent_id: 'agent_1',
  origin: { conversationId: 'c1' },
  needs: { tools: ['bash'], why: 'To run it' },
  ...overrides,
});
const show = () => render(<ScheduleNotice schedule="sched_1" messageId="run" />);
const allow = 'com_ui_events_notice_allow:1';

beforeEach(() => {
  jest.clearAllMocks();
  mockView = view();
  mockSchedule = schedule();
  mockLatest = 'reply';
  mockCreate = true;
});

it('allows what the agent asked for, then offers to go on', async () => {
  const shown = show();
  /** Its box has one edge, with no line of the event card inside. */
  expect(screen.getByRole('status')).toHaveClass('border');
  expect(screen.getByRole('status')).not.toHaveClass('border-t');
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_schedule_notice_no_tools');
  expect(screen.getByText('com_ui_follow_why:To run it,Lia')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: allow }));
  expect(mockConfirm).toHaveBeenCalledWith({
    offerDigest: 'digest',
    expectedRevision: null,
    lifetimeHours: 168,
    allow: {},
    tools: ['bash'],
  });
  mockView = active(['bash']);
  shown.rerender(<ScheduleNotice schedule="sched_1" messageId="run" />);
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_schedule_notice_allowed');
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_notice_continue' }));
  expect(mockAsk).toHaveBeenCalledWith(
    { text: 'com_ui_schedule_notice_continue_text' },
    expect.objectContaining({ overrideFiles: [] }),
  );
});

it('keeps what is allowed when it adds a tool', async () => {
  mockView = active(['web_search']);
  show();
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_events_notice_short');
  await userEvent.click(screen.getByRole('button', { name: allow }));
  expect(mockConfirm).toHaveBeenCalledWith(
    expect.objectContaining({ expectedRevision: 'r1', tools: ['web_search', 'bash'] }),
  );
});

it('opens the whole list where the agent asked for nothing', async () => {
  mockSchedule = schedule({ needs: undefined });
  show();
  expect(screen.queryByRole('button', { name: /notice_allow/ })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_notice_choose' }));
  expect(screen.getByRole('dialog')).toHaveTextContent('true');
});

it('offers the person to go on themselves after the last run', () => {
  mockSchedule = schedule({ finishedAt: '2026-01-01T00:00:00.000Z' });
  show();
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_schedule_notice_last');
  expect(screen.getAllByRole('button')).toHaveLength(1);
  expect(screen.getByRole('button', { name: 'com_ui_events_notice_continue' })).toBeEnabled();
});

it.each<[string, () => void]>([
  ['the run had what it needs', () => (mockView = active(['bash']))],
  ['its runs need no access', () => (mockView = view({ required: false }))],
  ['a person made it by hand', () => (mockSchedule = schedule({ origin: undefined }))],
  ['the chat went on', () => (mockLatest = 'later')],
])('says nothing where %s', (_name, arrange) => {
  arrange();
  show();
  expect(screen.queryByRole('status')).toBeNull();
});

it('offers no button to who may not allow anything', () => {
  mockCreate = false;
  show();
  expect(screen.getByRole('status')).toBeInTheDocument();
  expect(screen.queryByRole('button')).toBeNull();
});
