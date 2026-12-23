import { request } from 'librechat-data-provider';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useStreamStatus } from '../queries';

const NOT_READY = { code: 'SERVER_NOT_READY' };

const failure = (status: number, data: unknown = {}, retryAfter?: string) =>
  Object.assign(new Error(`HTTP ${status}`), {
    isAxiosError: true,
    response: { status, data, headers: retryAfter == null ? {} : { 'retry-after': retryAfter } },
  });

const advance = (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));

/** React Query tells its observers of an answer on a timer of its own. */
const settle = () => advance(10);

describe('useStreamStatus while the server is not ready', () => {
  let get: jest.SpyInstance;
  let client: QueryClient;

  const mount = async (conversationId = 'conversation-1') => {
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const view = renderHook((id: string) => useStreamStatus(id), {
      wrapper,
      initialProps: conversationId,
    });
    await advance(0);
    return view;
  };

  beforeEach(() => {
    jest.useFakeTimers();
    get = jest.spyOn(request, 'get');
    client = new QueryClient({
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });
  });

  afterEach(() => {
    client.clear();
    get.mockRestore();
    jest.useRealTimers();
  });

  it('asks again once `Retry-After` has passed and reports the later answer', async () => {
    get.mockRejectedValueOnce(failure(503, NOT_READY, '1')).mockResolvedValue({ active: false });
    const { result } = await mount();
    expect(result.current).toMatchObject({ isSuccess: false, isFetching: true });

    await advance(999);
    expect(get).toHaveBeenCalledTimes(1);

    await advance(1);
    expect(get).toHaveBeenCalledTimes(2);
    await settle();
    expect(result.current).toMatchObject({ isSuccess: true, data: { active: false } });
  });

  it.each([
    ['a longer wait as asked', '4', 4_000],
    ['no more than 30 seconds', '3600', 30_000],
    ['one second when the header is missing', undefined, 1_000],
    ['one second when the header is unusable', 'soon', 1_000],
    ['one second when the header allows no wait', '0', 1_000],
  ])('waits %s', async (_name, retryAfter, wait) => {
    get
      .mockRejectedValueOnce(failure(503, NOT_READY, retryAfter))
      .mockResolvedValue({ active: false });
    await mount();
    await advance(wait - 1);
    expect(get).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('keeps asking past the 30 seconds a stuck save may take, then gives up', async () => {
    get.mockRejectedValue(failure(503, NOT_READY, '1'));
    const { result } = await mount();
    await advance(30_000);
    expect(result.current.isFetching).toBe(true);

    await advance(1_000);
    expect(get).toHaveBeenCalledTimes(6);
    await settle();
    expect(result.current).toMatchObject({ isError: true, isFetching: false });

    await advance(120_000);
    expect(get).toHaveBeenCalledTimes(6);
  });

  it.each([
    ['another 503', failure(503, {}, '1')],
    ['a missing conversation', failure(404)],
    ['a server error', failure(500, NOT_READY)],
    ['a dropped connection', new Error('Network Error')],
  ])('asks once for %s', async (_name, error) => {
    get.mockRejectedValue(error);
    const { result } = await mount();
    await advance(120_000);
    expect(get).toHaveBeenCalledTimes(1);
    expect(result.current.isError).toBe(true);
  });

  it('stops asking about a chat the user left', async () => {
    get.mockImplementation((url: string) =>
      url.includes('conversation-1')
        ? Promise.reject(failure(503, NOT_READY, '1'))
        : Promise.resolve({ active: false }),
    );
    const { rerender, unmount } = await mount();
    rerender('conversation-2');
    await advance(120_000);
    const asked = get.mock.calls.filter(([url]) => String(url).includes('conversation-1'));
    expect(asked).toHaveLength(1);
    unmount();
  });
});
