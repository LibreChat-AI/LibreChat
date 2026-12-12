/**
 * @jest-environment jsdom
 */
import { act, render } from '@testing-library/react';
import { ChatPanel } from '../Panel';

/** Lets pending promises and React Query's scheduled work run. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

/** jsdom has no `fetch`; each route answers an empty page. */
const original = global.fetch;
const empty = (url: string): unknown => {
  if (url.includes('/api/convos')) return { conversations: [], nextCursor: null };
  if (url.includes('/api/agents')) return { data: [], has_more: false };
  if (url.includes('/api/messages')) return [];
  return {};
};
const fetch = jest.fn(async (url: string, _init?: RequestInit) => ({
  ok: true,
  json: async () => empty(url),
}));

beforeEach(() => {
  fetch.mockClear();
  global.fetch = fetch as unknown as typeof global.fetch;
});

afterEach(() => {
  global.fetch = original;
});

describe('ChatPanel with asynchronous headers', () => {
  it('awaits the host headers before each request and sends the token each one resolved', async () => {
    let count = 0;
    const headers = jest.fn(async () => ({ Authorization: `Bearer token-${++count}` }));
    const view = render(
      <ChatPanel baseUrl="https://example.test" headers={headers} sessionKey="account" />,
    );
    for (let i = 0; i < 20 && fetch.mock.calls.length < 2; i++) await settle();
    expect(fetch.mock.calls.length).toBeGreaterThan(1);
    const tokens = fetch.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get('authorization'),
    );
    expect(tokens.every((token) => token?.startsWith('Bearer token-'))).toBe(true);
    expect(new Set(tokens).size).toBe(tokens.length);
    view.unmount();
  });

  it('sends nothing for requests whose headers were still pending when it unmounted', async () => {
    const pending: Array<(fields: Record<string, string>) => void> = [];
    const headers = jest.fn(
      () => new Promise<Record<string, string>>((resolve) => pending.push(resolve)),
    );
    const view = render(
      <ChatPanel baseUrl="https://example.test" headers={headers} sessionKey="account" />,
    );
    await settle();
    expect(headers).toHaveBeenCalled();
    view.unmount();
    pending.forEach((resolve) => resolve({ Authorization: 'Bearer late' }));
    await settle();
    expect(fetch).not.toHaveBeenCalled();
  });
});
