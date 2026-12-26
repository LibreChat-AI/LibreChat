import { createElement } from 'react';
import { AxiosError, AxiosHeaders } from 'axios';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TArtifactCheck, TArtifactCheckRequest } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { Places } from '../follow';
import useFollow from '../follow';

const PAGE = 'https://artifacts.example/exhibit/token/view';
const kept: TArtifactCheck = { page: 'shown', stale: [] };
const ask = jest.fn<Promise<TArtifactCheck>, [TArtifactCheckRequest]>();
const onGone = jest.fn();
const onReplaced = jest.fn();
const places: Places = { shown: () => ['first', 'second'], renew: jest.fn() };

const refuse = (status: number): AxiosError => {
  const config = { headers: new AxiosHeaders() };
  const response = { status, config, data: {}, statusText: '', headers: {} };
  return new AxiosError('', undefined, config, null, response);
};
const see = (state: 'visible' | 'hidden') =>
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
const pass = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));
const tell = (target: EventTarget, type: string) =>
  act(async () => void target.dispatchEvent(new Event(type, { bubbles: true })));
const follow = () => {
  const client = new QueryClient();
  return renderHook(() => useFollow({ ask, onGone, onReplaced }, PAGE, { current: places }), {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children),
  });
};

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  ask.mockResolvedValue(kept);
  see('visible');
});
afterEach(() => jest.useRealTimers());

it('asks at least every 15 seconds, and not while nobody can see the page', async () => {
  follow();
  expect(ask).not.toHaveBeenCalled();
  await pass(15_000);
  expect(ask).toHaveBeenCalledTimes(1);
  expect(ask).toHaveBeenCalledWith({ page: PAGE, places: ['first', 'second'] });
  await pass(15_000);
  expect(ask).toHaveBeenCalledTimes(2);
  see('hidden');
  await tell(document, 'visibilitychange');
  await pass(60_000);
  expect(ask).toHaveBeenCalledTimes(2);
  see('visible');
  await tell(document, 'visibilitychange');
  expect(ask).toHaveBeenCalledTimes(3);
});

it('asks at once when the person comes back to the window or the network returns', async () => {
  follow();
  await pass(3_000);
  await tell(window, 'focus');
  await tell(window, 'focus');
  expect(ask).toHaveBeenCalledTimes(1);
  await tell(window, 'online');
  expect(ask).toHaveBeenCalledTimes(2);
});

it.each([
  ['the network is down', new AxiosError('Network Error')],
  ['there are too many requests', refuse(429)],
  ['the server fails', refuse(502)],
  ['something else answers', refuse(404)],
])('takes nothing away when %s, and asks again', async (_name, error) => {
  ask.mockRejectedValue(error);
  follow();
  await pass(15_000);
  await pass(15_000);
  expect(ask).toHaveBeenCalledTimes(2);
  expect(onGone).not.toHaveBeenCalled();
  expect(onReplaced).not.toHaveBeenCalled();
  expect(places.renew).not.toHaveBeenCalled();
});

it('passes on what it is told, and stops once the link has ended', async () => {
  ask
    .mockResolvedValueOnce({ page: 'shown', stale: [1] })
    .mockResolvedValueOnce({ page: 'replaced', stale: [] })
    .mockResolvedValue({ page: 'gone', stale: [] });
  follow();
  await pass(15_000);
  expect(places.renew).toHaveBeenCalledWith(['second']);
  await pass(15_000);
  expect(onReplaced).toHaveBeenCalledTimes(1);
  await pass(15_000);
  expect(onGone).toHaveBeenCalledTimes(1);
  await tell(window, 'online');
  await pass(60_000);
  expect(ask).toHaveBeenCalledTimes(3);
});

it('waits for one answer before it asks again', async () => {
  let answer = (_check: TArtifactCheck) => {};
  ask.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  follow();
  await pass(15_000);
  await tell(window, 'online');
  await pass(30_000);
  expect(ask).toHaveBeenCalledTimes(1);
  await act(async () => answer(kept));
  await pass(15_000);
  expect(ask).toHaveBeenCalledTimes(2);
});
