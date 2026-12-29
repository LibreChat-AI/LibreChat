import React, { useState } from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import type { TMessage, TScheduledChat } from 'librechat-data-provider';
import {
  useActiveJobs,
  ACTIVE_JOBS_POLL_MS,
  resetActiveJobsGrace,
  SCHEDULED_START_WAIT_MS,
  ACTIVE_JOBS_SUCCESSOR_GRACE_MS,
} from '~/data-provider/SSE/queries';
import useScheduledAnswer, { READ_RETRY_LIMIT, READ_RETRY_MS } from '../scheduled';
import { useGetMessagesByConvoId } from '~/data-provider/Messages/queries';
import { announceScheduleChange } from '~/data-provider/Schedules/tabs';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService } };
});

jest.mock('~/data-provider/Endpoints', () => ({
  useGetStartupConfig: () =>
    jest.requireActual('@tanstack/react-query').useQuery({
      queryKey: ['config'],
      queryFn: async () => ({ interface: { schedules: mockSchedules } }),
    }),
}));

jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider/SSE/queries'),
  ...jest.requireMock('~/data-provider/Endpoints'),
}));

const CHAT = 'chat-1';
const MINUTE = 60_000;

/** jsdom has none. As in a browser, a message reaches every channel but the one that sent it. */
class TabChannel {
  static open = new Set<TabChannel>();
  onmessage: ((event: { data: unknown }) => void) | null = null;

  constructor() {
    TabChannel.open.add(this);
  }

  postMessage(data: unknown) {
    TabChannel.open.forEach((channel) => {
      if (channel !== this) {
        channel.onmessage?.({ data });
      }
    });
  }

  close() {
    TabChannel.open.delete(this);
  }
}

const message = (messageId: string): TMessage => ({
  messageId,
  conversationId: CHAT,
  parentMessageId: null,
  text: messageId,
  isCreatedByUser: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

/** What the server would answer now. */
let scheduled: TScheduledChat | undefined;
let running: string[];
let answering: Record<string, string[]> | undefined;
let stored: TMessage[];
let mockSchedules: { use: boolean; fixed?: boolean };
let jobs: jest.SpyInstance;
let reads: jest.SpyInstance;
const clients: QueryClient[] = [];

/** Mounts before the chat does, and sends the first request. */
function Sidebar() {
  useActiveJobs();
  return null;
}

function Chat({ id, submitting }: { id: string; submitting: boolean }) {
  const [draft, setDraft] = useState('');
  useScheduledAnswer(id, submitting);
  const { data } = useGetMessagesByConvoId(id, undefined, { isStreaming: submitting });
  return (
    <>
      <ol>
        {data?.map((entry) => (
          <li key={entry.messageId}>{entry.text}</li>
        ))}
      </ol>
      <input aria-label="draft" value={draft} onChange={(event) => setDraft(event.target.value)} />
    </>
  );
}

/** One tab: its own cache and its own pane. */
async function open(id = CHAT, submitting = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  const tree = (props: { id: string; submitting: boolean }) => (
    <RecoilRoot>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[`/c/${props.id}`]}>
          <Sidebar />
          <Chat key={props.id} {...props} />
        </MemoryRouter>
      </QueryClientProvider>
    </RecoilRoot>
  );
  window.history.replaceState(null, '', `/c/${id}`);
  const view = render(tree({ id, submitting }));
  await pass(0);
  return {
    ...view,
    client,
    show: (props: { id?: string; submitting?: boolean }) => {
      window.history.replaceState(null, '', `/c/${props.id ?? id}`);
      view.rerender(tree({ id, submitting, ...props }));
    },
  };
}

/** One jump, for a stretch in which nothing should happen. `act` lets promises settle after it;
 *  the async advance would wait for a real timer each time, which takes 15 ms on Windows. */
const skip = (ms: number) =>
  act(async () => {
    jest.advanceTimersByTime(ms);
  });
/** In steps, so that the page renders in between as it does in a browser. */
async function pass(ms: number) {
  for (let left = ms; left > 0; left -= 1_000) {
    await skip(Math.min(left, 1_000));
  }
  await skip(1);
  await skip(1);
}
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
/** The chats that were asked about, one entry per request that asked. */
const asked = () => jobs.mock.calls.flatMap(([params]) => (params ? [params.scheduled] : []));
const texts = () => screen.getAllByRole('listitem').map((item) => item.textContent);

/** What a mutation in another tab of this browser does: that tab holds none of this one's data. */
const elsewhere = (chat: string) =>
  act(async () => announceScheduleChange(new QueryClient(), [chat]));

beforeEach(() => {
  Object.defineProperty(window, 'BroadcastChannel', { value: TabChannel, configurable: true });
  jest.useFakeTimers();
  resetActiveJobsGrace();
  stored = [message('question')];
  scheduled = {};
  running = [];
  answering = undefined;
  mockSchedules = { use: true, fixed: true };
  jobs = jest.spyOn(dataService, 'getActiveJobs').mockImplementation(async (params) => ({
    activeJobIds: running,
    ...(answering && { answering }),
    ...(params && scheduled && { scheduled }),
  }));
  reads = jest
    .spyOn(dataService, 'getMessagesByConvoId')
    .mockImplementation(async () => [...stored]);
});

afterEach(() => {
  TabChannel.open.clear();
  clients.splice(0).forEach((client) => client.clear());
  focusManager.setFocused(undefined);
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('shows the answer of a run it saw going on', async () => {
  scheduled = { nextRunAt: at(2 * MINUTE) };
  await open();
  await pass(2 * MINUTE);
  scheduled = { running: true };
  await pass(3 * ACTIVE_JOBS_POLL_MS);
  expect(reads).toHaveBeenCalledTimes(1);

  stored = [...stored, message('answer')];
  scheduled = {};
  await pass(ACTIVE_JOBS_POLL_MS);
  expect(texts()).toEqual(['question', 'answer']);
  expect(reads).toHaveBeenCalledTimes(2);
});

describe.each([{ use: true, fixed: true }, { use: false }])('with schedules %j', (schedules) => {
  beforeEach(() => {
    mockSchedules = schedules;
    stored = [{ ...message('question'), isCreatedByUser: true }];
    running = ['resp_1'];
    answering = { [CHAT]: ['resp_1'] };
  });

  it('shows the answer of an API run that went on when the chat was opened', async () => {
    await open();
    await pass(3 * ACTIVE_JOBS_POLL_MS);
    expect(reads).toHaveBeenCalledTimes(1);

    stored = [...stored, message('answer')];
    running = [];
    answering = undefined;
    await pass(ACTIVE_JOBS_POLL_MS);
    expect(texts()).toEqual(['question', 'answer']);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it('refreshes messages when a concurrent run changes but ignores a new listing order', async () => {
    running = ['resp_1', 'resp_2'];
    answering = { [CHAT]: running };
    await open();
    stored = [...stored, message('answer')];
    answering = { [CHAT]: ['resp_2', 'resp_1'] };
    await pass(ACTIVE_JOBS_POLL_MS);
    expect(texts()).toEqual(['question']);

    running = ['resp_2', 'resp_3'];
    answering = { [CHAT]: running };
    await pass(ACTIVE_JOBS_POLL_MS);
    expect(texts()).toEqual(['question', 'answer']);
  });

  it('shows the question of an API run that begins in the open chat', async () => {
    stored = [message('before')];
    running = ['resp_0'];
    answering = undefined;
    await open();
    stored = [...stored, message('question')];
    answering = { [CHAT]: ['resp_1'] };
    await pass(ACTIVE_JOBS_POLL_MS);
    expect(texts()).toEqual(['before', 'question']);
  });

  it('shows the question of a run that follows another between two answers', async () => {
    await open();
    stored = [...stored, message('answer'), { ...message('next question'), isCreatedByUser: true }];
    running = ['resp_2'];
    answering = { [CHAT]: ['resp_2'] };
    await pass(ACTIVE_JOBS_POLL_MS);
    expect(texts()).toEqual(['question', 'answer', 'next question']);
  });

  it('waits for the answer of a run whose job has ended', async () => {
    running = [];
    await open();
    await pass(2 * ACTIVE_JOBS_SUCCESSOR_GRACE_MS);
    stored = [...stored, message('answer')];
    answering = undefined;
    await pass(ACTIVE_JOBS_POLL_MS);
    expect(texts()).toEqual(['question', 'answer']);
  });

  it('shows a question that was stored just after the messages were read', async () => {
    const question = stored;
    stored = [message('before')];
    let list = () => {};
    const listed = new Promise<void>((resolve) => (list = resolve));
    jobs.mockImplementationOnce(async () => {
      await listed;
      return { activeJobIds: running, answering };
    });
    await open();
    expect(texts()).toEqual(['before']);
    stored = [...stored, ...question];
    list();
    await pass(1_000);
    expect(texts()).toEqual(['before', 'question']);
  });

  it('shows a question that the first read of the messages, still under way, misses', async () => {
    const question = stored;
    const before = [message('before')];
    let answer = () => {};
    reads.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => (answer = resolve));
      return before;
    });
    stored = [...before, ...question];
    await open();
    await pass(1_000);
    answer();
    await pass(1_000);
    expect(texts()).toEqual(['before', 'question']);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it('finds the run of a question that was stored just after an empty answer', async () => {
    running = [];
    answering = undefined;
    const view = await open('chat-0');
    await skip(MINUTE);
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await pass(1_000);
    answering = { [CHAT]: ['resp_1'] };
    view.show({ id: CHAT });
    await pass(ACTIVE_JOBS_POLL_MS);
    stored = [...stored, message('answer')];
    answering = undefined;
    await pass(ACTIVE_JOBS_POLL_MS);
    expect(texts()).toEqual(['question', 'answer']);
  });

  it('asks for a run when a chat that ends in a question is opened later', async () => {
    running = [];
    answering = undefined;
    const view = await open('chat-0');
    await pass(MINUTE);
    const sent = jobs.mock.calls.length;
    running = ['resp_1'];
    answering = { [CHAT]: ['resp_1'] };
    view.show({ id: CHAT });
    await pass(1_000);
    expect(jobs).toHaveBeenCalledTimes(sent + 1);
    stored = [...stored, message('answer')];
    running = [];
    answering = undefined;
    await pass(ACTIVE_JOBS_POLL_MS);
    expect(texts()).toEqual(['question', 'answer']);
  });
});

it('shows the answer of a run that started late and was over before it looked', async () => {
  scheduled = { nextRunAt: at(MINUTE) };
  await open();
  await pass(3 * MINUTE);
  expect(texts()).toEqual(['question']);

  stored = [...stored, message('answer')];
  scheduled = { nextRunAt: at(60 * MINUTE) };
  await pass(ACTIVE_JOBS_POLL_MS);
  expect(texts()).toEqual(['question', 'answer']);

  const sent = jobs.mock.calls.length;
  await pass(30 * MINUTE);
  expect(jobs).toHaveBeenCalledTimes(sent);
  expect(reads).toHaveBeenCalledTimes(2);
});

it('asks nothing between loading and the planned time, and nothing at all without a plan', async () => {
  scheduled = { nextRunAt: at(60 * MINUTE) };
  const view = await open();
  expect(jobs).toHaveBeenCalledTimes(1);
  await skip(59 * MINUTE);
  expect(jobs).toHaveBeenCalledTimes(1);
  view.unmount();

  scheduled = {};
  await open();
  await skip(24 * 60 * MINUTE);
  expect(jobs).toHaveBeenCalledTimes(2);
});

it('shows the answer of a schedule another tab made after the chat was opened', async () => {
  await open();
  scheduled = { nextRunAt: at(2 * MINUTE) };
  await elsewhere(CHAT);
  await pass(2 * MINUTE);

  stored = [...stored, message('answer')];
  scheduled = { nextRunAt: at(60 * MINUTE) };
  await pass(ACTIVE_JOBS_POLL_MS);
  expect(texts()).toEqual(['question', 'answer']);
});

it('shows a run started in another tab that was over before this one asked', async () => {
  await open();
  stored = [...stored, message('answer')];
  await elsewhere(CHAT);
  await pass(0);
  expect(texts()).toEqual(['question', 'answer']);
});

it("leaves a chat alone when another chat's schedule changed", async () => {
  await open();
  stored = [...stored, message('answer')];
  await elsewhere('chat-2');
  await pass(ACTIVE_JOBS_POLL_MS);
  expect(texts()).toEqual(['question']);
});

it('waits for a time further away than one timer reaches', async () => {
  const month = 30 * 24 * 60 * MINUTE;
  scheduled = { nextRunAt: at(month) };
  await open();
  await skip(2 ** 31 - 1);
  await skip(month - MINUTE - 2 ** 31);
  expect(jobs).toHaveBeenCalledTimes(1);
  await pass(2 * MINUTE);
  expect(jobs.mock.calls.length).toBeGreaterThan(1);
});

it('stops asking for a run that does not start, and finds its answer on return', async () => {
  scheduled = { nextRunAt: at(MINUTE) };
  await open();
  await pass(MINUTE + SCHEDULED_START_WAIT_MS + ACTIVE_JOBS_POLL_MS);
  const sent = jobs.mock.calls.length;
  await skip(60 * MINUTE);
  expect(jobs).toHaveBeenCalledTimes(sent);

  stored = [...stored, message('answer')];
  scheduled = {};
  focusManager.setFocused(false);
  focusManager.setFocused(true);
  await pass(0);
  expect(texts()).toEqual(['question', 'answer']);
});

it('leaves ordinary polls as they are, and asks once more after an answer', async () => {
  running = [CHAT];
  await open();
  await pass(MINUTE);
  expect(jobs.mock.calls.length).toBeGreaterThan(MINUTE / ACTIVE_JOBS_POLL_MS);
  expect(asked()).toEqual([CHAT]);

  running = [];
  await pass(ACTIVE_JOBS_SUCCESSOR_GRACE_MS + MINUTE);
  expect(asked()).toEqual([CHAT, CHAT]);
});

it('learns of a schedule that the answer on screen made', async () => {
  running = [CHAT];
  await open();
  await pass(4 * ACTIVE_JOBS_POLL_MS);
  scheduled = { nextRunAt: at(5 * MINUTE) };
  running = [];
  await pass(ACTIVE_JOBS_SUCCESSOR_GRACE_MS + MINUTE);

  stored = [...stored, message('answer')];
  scheduled = {};
  await pass(4 * MINUTE);
  expect(texts()).toEqual(['question', 'answer']);
});

it('asks on return to the tab', async () => {
  await open();
  await skip(MINUTE);
  focusManager.setFocused(false);
  focusManager.setFocused(true);
  await pass(MINUTE);
  expect(asked()).toEqual([CHAT, CHAT]);
  expect(jobs).toHaveBeenCalledTimes(2);
});

it('asks about a chat opened later, for that chat alone', async () => {
  const view = await open();
  view.show({ id: 'chat-2' });
  await pass(MINUTE);
  expect(asked()).toEqual([CHAT, 'chat-2']);
  expect(jobs).toHaveBeenCalledTimes(2);
});

it('reads nothing again for a chat opened after its time', async () => {
  scheduled = { nextRunAt: at(-MINUTE) };
  await open();
  await pass(ACTIVE_JOBS_POLL_MS);
  expect(reads).toHaveBeenCalledTimes(1);
});

it('never asks where schedules cannot continue a chat', async () => {
  mockSchedules = { use: true };
  const view = await open();
  view.show({ id: 'chat-2' });
  await pass(MINUTE);
  focusManager.setFocused(false);
  focusManager.setFocused(true);
  await pass(MINUTE);
  /** The first request leaves before the page has its config. */
  expect(asked()).toEqual([CHAT]);
});

it('keeps what the person is typing', async () => {
  scheduled = { running: true };
  await open();
  const input = screen.getByLabelText('draft');
  input.focus();
  fireEvent.change(input, { target: { value: 'half a sen' } });

  stored = [...stored, message('answer')];
  scheduled = {};
  await pass(ACTIVE_JOBS_POLL_MS);
  expect(texts()).toEqual(['question', 'answer']);
  expect(screen.getByLabelText('draft')).toBe(input);
  expect(input).toHaveValue('half a sen');
  expect(input).toHaveFocus();
});

it('waits for the end of an answer the page is receiving', async () => {
  scheduled = { running: true };
  const view = await open(CHAT, true);
  view.client.setQueryData([QueryKeys.messages, CHAT], [...stored, message('own, so far')]);
  scheduled = {};
  await pass(6 * ACTIVE_JOBS_POLL_MS);
  expect(reads).toHaveBeenCalledTimes(1);
  expect(texts()).toEqual(['question', 'own, so far']);

  stored = [...stored, message('answer'), message('own, whole')];
  view.show({ submitting: false });
  await pass(0);
  expect(texts()).toEqual(['question', 'answer', 'own, whole']);
  expect(reads).toHaveBeenCalledTimes(2);
});

it('reads again when something else wrote to the messages during the read', async () => {
  scheduled = { running: true };
  const view = await open();
  let finish: (messages: TMessage[]) => void = () => undefined;
  reads.mockImplementationOnce(() => new Promise<TMessage[]>((resolve) => (finish = resolve)));
  scheduled = {};
  await pass(ACTIVE_JOBS_POLL_MS);
  expect(reads).toHaveBeenCalledTimes(2);

  const own = [...stored, message('own')];
  view.client.setQueryData([QueryKeys.messages, CHAT], own);
  await pass(0);
  expect(texts()).toEqual(['question', 'own']);

  stored = [...own, message('answer')];
  finish([message('question'), message('answer')]);
  await pass(0);
  expect(texts()).toEqual(['question', 'own', 'answer']);
  expect(reads).toHaveBeenCalledTimes(3);
});

it('reads again when the page starts receiving an answer during the read', async () => {
  scheduled = { running: true };
  const view = await open();
  let finish: (messages: TMessage[]) => void = () => undefined;
  reads.mockImplementationOnce(() => new Promise<TMessage[]>((resolve) => (finish = resolve)));
  scheduled = {};
  await pass(ACTIVE_JOBS_POLL_MS);

  const own = [...stored, message('own')];
  view.client.setQueryData([QueryKeys.messages, CHAT], own);
  view.show({ submitting: true });
  finish([...stored, message('answer')]);
  await pass(0);
  expect(texts()).toEqual(['question', 'own']);

  stored = [...own, message('answer')];
  view.show({ submitting: false });
  await pass(0);
  expect(texts()).toEqual(['question', 'own', 'answer']);
});

/** Keeps the next read of the messages open until the test answers it. */
const holdRead = () => {
  let finish: (messages: TMessage[]) => void = () => undefined;
  reads.mockImplementationOnce(() => new Promise<TMessage[]>((resolve) => (finish = resolve)));
  return (messages: TMessage[]) => finish(messages);
};

it('keeps a mark that arrives as the read before it is done', async () => {
  const view = await open();
  const finish = holdRead();
  await elsewhere(CHAT);

  const { client } = view;
  const invalidate = client.invalidateQueries.bind(client);
  let marked = false;
  /** The lists are asked for right after the mark is cleared, before the page renders again. */
  jest.spyOn(client, 'invalidateQueries').mockImplementation((...args: unknown[]) => {
    if (!marked && JSON.stringify(args[0]).includes(QueryKeys.allConversations)) {
      marked = true;
      announceScheduleChange(new QueryClient(), [CHAT]);
    }
    return invalidate(...(args as Parameters<typeof invalidate>));
  });
  finish([...stored]);
  await pass(0);
  expect(marked).toBe(true);

  stored = [...stored, message('answer')];
  await elsewhere(CHAT);
  await pass(0);
  expect(texts()).toEqual(['question', 'answer']);
});

it('reads again for a mark that arrives during a read', async () => {
  await open();
  const finish = holdRead();
  await elsewhere(CHAT);
  const older = [...stored];

  stored = [...stored, message('answer')];
  await elsewhere(CHAT);
  finish(older);
  await pass(0);
  expect(texts()).toEqual(['question', 'answer']);
});

it('reads again for a mark that arrives while the chat is first loading', async () => {
  const finish = holdRead();
  await open();
  const older = [...stored];

  stored = [...stored, message('answer')];
  await elsewhere(CHAT);
  finish(older);
  await pass(0);
  expect(texts()).toEqual(['question', 'answer']);
});

it('shows the answer in each of two tabs', async () => {
  scheduled = { running: true };
  await open();
  await open();
  stored = [...stored, message('answer')];
  scheduled = {};
  await pass(ACTIVE_JOBS_POLL_MS);
  expect(texts()).toEqual(['question', 'answer', 'question', 'answer']);
  expect(reads).toHaveBeenCalledTimes(4);
});

it('keeps the plan it knew when the server cannot say', async () => {
  scheduled = { running: true };
  await open();
  scheduled = undefined;
  await pass(ACTIVE_JOBS_POLL_MS);
  expect(reads).toHaveBeenCalledTimes(1);
  stored = [...stored, message('answer')];
  scheduled = {};
  await pass(ACTIVE_JOBS_POLL_MS);
  expect(texts()).toEqual(['question', 'answer']);
});

describe('when the messages cannot be read after a run', () => {
  const endWithFailedRead = async () => {
    scheduled = { running: true };
    await open();
    reads.mockRejectedValue(new Error('offline'));
    stored = [...stored, message('answer')];
    scheduled = {};
    await pass(ACTIVE_JOBS_POLL_MS);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(texts()).toEqual(['question']);
  };
  const recover = () => reads.mockImplementation(async () => [...stored]);

  it('reads them again after a pause', async () => {
    await endWithFailedRead();
    recover();
    await pass(READ_RETRY_MS);
    expect(texts()).toEqual(['question', 'answer']);
    await pass(MINUTE);
    expect(reads).toHaveBeenCalledTimes(3);
  });

  it('gives up after a few tries, and tries again on return to the tab', async () => {
    await endWithFailedRead();
    await pass((READ_RETRY_LIMIT + 5) * READ_RETRY_MS);
    expect(reads).toHaveBeenCalledTimes(2 + READ_RETRY_LIMIT);

    /** A new mark starts anew: its read, and as many tries as the first one had. */
    await elsewhere(CHAT);
    await pass((READ_RETRY_LIMIT + 5) * READ_RETRY_MS);
    expect(reads).toHaveBeenCalledTimes(2 * (1 + READ_RETRY_LIMIT) + 1);

    recover();
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await pass(0);
    expect(texts()).toEqual(['question', 'answer']);
  });

  it('reads them again on the next poll of a running job', async () => {
    running = ['another-chat'];
    await endWithFailedRead();
    recover();
    await pass(ACTIVE_JOBS_POLL_MS);
    expect(texts()).toEqual(['question', 'answer']);
  });
});
