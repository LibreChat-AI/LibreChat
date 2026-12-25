import React, { useState } from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import type { TMessage, TScheduledChat } from 'librechat-data-provider';
import { resetActiveJobsGrace, ACTIVE_JOBS_POLL_MS } from '~/data-provider/SSE/queries';
import { useGetMessagesByConvoId } from '~/data-provider/Messages/queries';
import useScheduledAnswer, { SCHEDULED_START_WAIT_MS } from '../scheduled';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService } };
});

jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider/SSE/queries'),
}));

const CHAT = 'chat-1';
const MINUTE = 60_000;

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
let scheduled: TScheduledChat[] | undefined;
let stored: TMessage[];
let jobs: jest.SpyInstance;
let reads: jest.SpyInstance;
const clients: QueryClient[] = [];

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
          <Chat {...props} />
        </MemoryRouter>
      </QueryClientProvider>
    </RecoilRoot>
  );
  const view = render(tree({ id, submitting }));
  await pass(0);
  return {
    ...view,
    client,
    show: (props: { id?: string; submitting?: boolean }) =>
      view.rerender(tree({ id, submitting, ...props })),
  };
}

/** One jump, for a stretch in which nothing should happen. */
const skip = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));
/** In steps, so that the page renders in between as it does in a browser. */
async function pass(ms: number) {
  for (let left = ms; left > 0; left -= 1_000) {
    await skip(Math.min(left, 1_000));
  }
  await skip(1);
  await skip(1);
}
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const texts = () => screen.getAllByRole('listitem').map((item) => item.textContent);

beforeEach(() => {
  jest.useFakeTimers();
  resetActiveJobsGrace();
  stored = [message('question')];
  scheduled = [];
  jest.spyOn(dataService, 'getStartupConfig').mockReturnValue(new Promise(() => undefined));
  jobs = jest
    .spyOn(dataService, 'getActiveJobs')
    .mockImplementation(async () => ({ activeJobIds: [], ...(scheduled && { scheduled }) }));
  reads = jest
    .spyOn(dataService, 'getMessagesByConvoId')
    .mockImplementation(async () => [...stored]);
});

afterEach(() => {
  clients.splice(0).forEach((client) => client.clear());
  focusManager.setFocused(undefined);
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('shows the answer of a run it saw going on', async () => {
  scheduled = [{ conversationId: CHAT, nextRunAt: at(2 * MINUTE) }];
  await open();
  await pass(2 * MINUTE);
  scheduled = [{ conversationId: CHAT, running: true }];
  await pass(3 * ACTIVE_JOBS_POLL_MS);
  expect(reads).toHaveBeenCalledTimes(1);

  stored = [...stored, message('answer')];
  scheduled = [];
  await pass(ACTIVE_JOBS_POLL_MS);
  expect(texts()).toEqual(['question', 'answer']);
  expect(reads).toHaveBeenCalledTimes(2);
});

it('shows the answer of a run that started late and was over before it looked', async () => {
  scheduled = [{ conversationId: CHAT, nextRunAt: at(MINUTE) }];
  await open();
  await pass(3 * MINUTE);
  expect(texts()).toEqual(['question']);

  stored = [...stored, message('answer')];
  scheduled = [{ conversationId: CHAT, nextRunAt: at(60 * MINUTE) }];
  await pass(ACTIVE_JOBS_POLL_MS);
  expect(texts()).toEqual(['question', 'answer']);

  const asked = jobs.mock.calls.length;
  await pass(30 * MINUTE);
  expect(jobs).toHaveBeenCalledTimes(asked);
  expect(reads).toHaveBeenCalledTimes(2);
});

it('asks nothing between loading and the planned time, and nothing at all without a plan', async () => {
  scheduled = [{ conversationId: CHAT, nextRunAt: at(60 * MINUTE) }];
  const view = await open();
  expect(jobs).toHaveBeenCalledTimes(1);
  await skip(59 * MINUTE);
  expect(jobs).toHaveBeenCalledTimes(1);
  view.unmount();

  scheduled = [];
  await open();
  await skip(24 * 60 * MINUTE);
  expect(jobs).toHaveBeenCalledTimes(2);
});

it('waits for a time further away than one timer reaches', async () => {
  const month = 30 * 24 * 60 * MINUTE;
  scheduled = [{ conversationId: CHAT, nextRunAt: at(month) }];
  await open();
  await skip(2 ** 31 - 1);
  await skip(month - MINUTE - 2 ** 31);
  expect(jobs).toHaveBeenCalledTimes(1);
  await pass(2 * MINUTE);
  expect(jobs.mock.calls.length).toBeGreaterThan(1);
});

it('stops asking for a run that does not start, and finds its answer on return', async () => {
  scheduled = [{ conversationId: CHAT, nextRunAt: at(MINUTE) }];
  await open();
  await pass(MINUTE + SCHEDULED_START_WAIT_MS + ACTIVE_JOBS_POLL_MS);
  const asked = jobs.mock.calls.length;
  await skip(60 * MINUTE);
  expect(jobs).toHaveBeenCalledTimes(asked);

  stored = [...stored, message('answer')];
  scheduled = [];
  focusManager.setFocused(false);
  focusManager.setFocused(true);
  await pass(0);
  expect(texts()).toEqual(['question', 'answer']);
});

it('leaves a chat no schedule writes into alone', async () => {
  scheduled = [{ conversationId: 'chat-2', nextRunAt: at(MINUTE) }];
  const view = await open();
  await pass(5 * MINUTE);
  expect(jobs).toHaveBeenCalledTimes(1);
  expect(reads).toHaveBeenCalledTimes(1);

  /** Opened after its time: only a run it can compare with counts as over. */
  view.show({ id: 'chat-2' });
  await pass(0);
  const before = reads.mock.calls.length;
  scheduled = [];
  await pass(ACTIVE_JOBS_POLL_MS);
  expect(reads).toHaveBeenCalledTimes(before + 1);
  expect(reads).toHaveBeenLastCalledWith('chat-2', expect.anything());
});

it('keeps what the person is typing', async () => {
  scheduled = [{ conversationId: CHAT, running: true }];
  await open();
  const input = screen.getByLabelText('draft');
  input.focus();
  fireEvent.change(input, { target: { value: 'half a sen' } });

  stored = [...stored, message('answer')];
  scheduled = [];
  await pass(ACTIVE_JOBS_POLL_MS);
  expect(texts()).toEqual(['question', 'answer']);
  expect(screen.getByLabelText('draft')).toBe(input);
  expect(input).toHaveValue('half a sen');
  expect(input).toHaveFocus();
});

it('waits for the end of an answer the page is receiving', async () => {
  scheduled = [{ conversationId: CHAT, running: true }];
  const view = await open(CHAT, true);
  view.client.setQueryData([QueryKeys.messages, CHAT], [...stored, message('own, so far')]);
  scheduled = [];
  await pass(6 * ACTIVE_JOBS_POLL_MS);
  expect(reads).toHaveBeenCalledTimes(1);
  expect(texts()).toEqual(['question', 'own, so far']);

  stored = [...stored, message('answer'), message('own, whole')];
  view.show({ submitting: false });
  await pass(0);
  expect(texts()).toEqual(['question', 'answer', 'own, whole']);
  expect(reads).toHaveBeenCalledTimes(2);
});

it('reads again when the page wrote to the messages during the read', async () => {
  scheduled = [{ conversationId: CHAT, running: true }];
  const view = await open();
  let finish: (messages: TMessage[]) => void = () => undefined;
  reads.mockImplementationOnce(() => new Promise<TMessage[]>((resolve) => (finish = resolve)));
  scheduled = [];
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

it('shows the answer in each of two tabs', async () => {
  scheduled = [{ conversationId: CHAT, running: true }];
  await open();
  await open();
  stored = [...stored, message('answer')];
  scheduled = [];
  await pass(ACTIVE_JOBS_POLL_MS);
  expect(texts()).toEqual(['question', 'answer', 'question', 'answer']);
  expect(reads).toHaveBeenCalledTimes(4);
});

it('keeps the plan it knew when the server cannot say', async () => {
  scheduled = [{ conversationId: CHAT, running: true }];
  await open();
  scheduled = undefined;
  await pass(ACTIVE_JOBS_POLL_MS);
  expect(reads).toHaveBeenCalledTimes(1);
  stored = [...stored, message('answer')];
  scheduled = [];
  await pass(ACTIVE_JOBS_POLL_MS);
  expect(texts()).toEqual(['question', 'answer']);
});
