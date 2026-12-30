import { Provider, createStore } from 'jotai';
import { QueryKeys } from 'librechat-data-provider';
import { isSubmittingFamily } from '@librechat/chat/react';
import { act, fireEvent, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import useNoticeRuns from '../notice';

const INTERVAL_MS = 30_000;

async function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const store = createStore();
  const read = jest.fn(async (): Promise<unknown> => ({ activeJobIds: [] }));
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <Provider store={store}>{children}</Provider>
    </QueryClientProvider>
  );
  const view = renderHook(
    () => {
      useQuery([QueryKeys.activeJobs], read, { staleTime: 5_000 });
      useNoticeRuns(INTERVAL_MS);
    },
    { wrapper },
  );
  const pass = (ms: number) => act(async () => jest.advanceTimersByTimeAsync(ms));
  await pass(0);
  read.mockClear();
  return { ...view, store, read, pass };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('asks for nothing while nobody touches the page', async () => {
  const { read, pass } = await setup();
  await pass(3_600_000);
  expect(read).not.toHaveBeenCalled();
});

it.each(['pointerMove', 'pointerDown', 'keyDown'] as const)(
  'asks once on %s when the last answer is older than the interval',
  async (input) => {
    const { read, pass } = await setup();
    await pass(INTERVAL_MS - 1);
    fireEvent[input](document.body);
    expect(read).not.toHaveBeenCalled();

    await pass(1);
    for (let i = 0; i < 50; i++) fireEvent[input](document.body);
    expect(read).toHaveBeenCalledTimes(1);

    await pass(INTERVAL_MS - 1);
    fireEvent[input](document.body);
    expect(read).toHaveBeenCalledTimes(1);
    await pass(1);
    fireEvent[input](document.body);
    expect(read).toHaveBeenCalledTimes(2);
  },
);

it('counts from any answer, whoever asked for it', async () => {
  const { read, pass } = await setup();
  await pass(INTERVAL_MS - 5_000);
  act(() => void window.dispatchEvent(new Event('visibilitychange')));
  await pass(0);
  const others = read.mock.calls.length;
  expect(others).toBe(1);
  await pass(INTERVAL_MS - 5_000);
  fireEvent.keyDown(document.body);
  expect(read).toHaveBeenCalledTimes(others);
});

it('does not ask while a look is on its way, nor sooner after a failed one', async () => {
  const { read, pass } = await setup();
  let fail: (error: Error) => void = () => undefined;
  read.mockImplementation(() => new Promise((_resolve, reject) => (fail = reject)));
  jest.spyOn(console, 'error').mockImplementation();
  await pass(INTERVAL_MS);
  fireEvent.keyDown(document.body);
  await pass(INTERVAL_MS);
  fireEvent.keyDown(document.body);
  expect(read).toHaveBeenCalledTimes(1);

  await act(async () => fail(new Error('offline')));
  await pass(INTERVAL_MS - 1);
  fireEvent.keyDown(document.body);
  expect(read).toHaveBeenCalledTimes(1);
  await pass(1);
  fireEvent.keyDown(document.body);
  expect(read).toHaveBeenCalledTimes(2);
});

it('does not ask in a hidden tab or while an answer is written here', async () => {
  const { read, store, pass } = await setup();
  await pass(INTERVAL_MS);
  const visibility = jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  fireEvent.pointerMove(document.body);
  visibility.mockReturnValue('visible');
  act(() => store.set(isSubmittingFamily(0), true));
  fireEvent.keyDown(document.body);
  expect(read).not.toHaveBeenCalled();

  act(() => store.set(isSubmittingFamily(0), false));
  fireEvent.keyDown(document.body);
  expect(read).toHaveBeenCalledTimes(1);
});

it('stops with the page', async () => {
  const { read, unmount, pass } = await setup();
  unmount();
  await pass(INTERVAL_MS);
  fireEvent.keyDown(document.body);
  expect(read).not.toHaveBeenCalled();
});
