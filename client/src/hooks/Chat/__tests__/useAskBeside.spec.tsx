import React from 'react';
import { Provider, createStore } from 'jotai';
import { ToastContext } from '@librechat/client';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Constants, QueryKeys, ForkOptions } from 'librechat-data-provider';
import {
  sideChatAtom,
  sideChatBesideAtom,
  sideChatRequestAtom,
  pendingQuotesByConvoId,
} from '@librechat/chat/react';
import useAskBeside from '../useAskBeside';

const mockFork = jest.fn();
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      forkConversation: (...args: unknown[]) => mockFork(...args),
    },
  };
});
let mockLatest: string | undefined;
jest.mock('~/hooks/Messages/useLatestMessage', () => ({
  useGetLatestMessage: () => () => (mockLatest ? { messageId: mockLatest } : null),
}));
jest.mock('~/hooks/useLocalize', () => ({ __esModule: true, default: () => (key: string) => key }));

const CHAT = 'conversation-1';
/** Two turns, then a third with two answers. */
const messages = [
  { messageId: 'q1', parentMessageId: Constants.NO_PARENT, isCreatedByUser: true },
  { messageId: 'a1', parentMessageId: 'q1', isCreatedByUser: false },
  { messageId: 'q2', parentMessageId: 'a1', isCreatedByUser: true },
  { messageId: 'a2', parentMessageId: 'q2', isCreatedByUser: false },
  { messageId: 'q3', parentMessageId: 'a2', isCreatedByUser: true },
  { messageId: 'a3', parentMessageId: 'q3', isCreatedByUser: false },
  { messageId: 'a3-again', parentMessageId: 'q3', isCreatedByUser: false },
];

function setup({ available = true, enabled = true, isSubmitting = false } = {}) {
  const store = createStore();
  const client = new QueryClient();
  store.set(sideChatBesideAtom, available ? { conversationId: CHAT } : null);
  client.setQueryData([QueryKeys.messages, CHAT], messages);
  const showToast = jest.fn();
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>
      <Provider store={store}>
        <ToastContext.Provider value={{ showToast }}>{children}</ToastContext.Provider>
      </Provider>
    </QueryClientProvider>
  );
  const { result, rerender } = renderHook(
    (submitting: boolean) =>
      useAskBeside({ index: 0, conversationId: CHAT, enabled, isSubmitting: submitting }),
    { wrapper, initialProps: isSubmitting },
  );
  const ask = async (messageId: string, text = `about ${messageId}`) => {
    let opened: boolean | undefined;
    await act(async () => {
      opened = await result.current?.({ messageId, text });
    });
    return opened;
  };
  const shown = () => store.get(sideChatAtom)?.conversation.conversationId;
  const quotes = (id: string) => store.get(pendingQuotesByConvoId(id));
  return { ask, shown, store, quotes, result, rerender, showToast };
}

describe('useAskBeside', () => {
  beforeEach(() => {
    let made = 0;
    mockLatest = 'a2';
    mockFork.mockReset();
    mockFork.mockImplementation(async () => ({
      conversation: { conversationId: `fork-${++made}`, endpoint: 'agents' },
      messages: [],
    }));
  });

  it('is not offered where no side chat can be shown or made', () => {
    expect(setup({ available: false }).result.current).toBeUndefined();
    expect(setup({ enabled: false }).result.current).toBeUndefined();
  });

  it('copies the whole branch on screen, with the passage as its quote', async () => {
    const { ask, shown, store, quotes } = setup();
    expect(await ask('a1')).toBe(true);
    expect(mockFork).toHaveBeenCalledWith({
      messageId: 'a2',
      conversationId: CHAT,
      option: ForkOptions.DIRECT_PATH,
    });
    expect(shown()).toBe('fork-1');
    expect(quotes('fork-1')).toEqual(['about a1']);
    expect(quotes(CHAT)).toEqual([]);
    expect(store.get(sideChatRequestAtom)).toBeNull();
  });

  it('goes on in the open side chat unless the passage is newer than its copy', async () => {
    const { ask, shown, quotes } = setup();
    await ask('a2');
    mockLatest = 'a3';
    await ask('q1');
    await ask('q1');
    expect(mockFork).toHaveBeenCalledTimes(1);
    expect(quotes('fork-1')).toEqual(['about a2', 'about q1']);

    await ask('a3');
    expect(mockFork).toHaveBeenLastCalledWith(expect.objectContaining({ messageId: 'a3' }));
    expect(shown()).toBe('fork-2');
    expect(quotes('fork-2')).toEqual(['about a3']);

    /** Another answer to the same question, which that copy never held. */
    mockLatest = 'a3-again';
    await ask('a3-again');
    expect(mockFork).toHaveBeenCalledTimes(3);
  });

  it('says when the open side chat can take no more quotes', async () => {
    const { ask, quotes, showToast } = setup();
    for (let i = 0; i < 10; i++) {
      await ask('a1', `passage ${i}`);
    }
    expect(await ask('a1', 'one too many')).toBe(false);
    expect(quotes('fork-1')).toHaveLength(10);
    expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'com_ui_quote_limit' }),
    );
  });

  it('forks again once the side chat was closed', async () => {
    const { ask, store } = setup();
    await ask('a1');
    act(() => store.set(sideChatAtom, null));
    await ask('a1');
    expect(mockFork).toHaveBeenCalledTimes(2);
  });

  it('quotes an answer still being written to a copy of the turns before it', async () => {
    mockLatest = 'a3';
    const { ask, quotes, rerender } = setup({ isSubmitting: true });
    expect(await ask('a3')).toBe(true);
    expect(await ask('a3', 'more of it')).toBe(true);
    expect(mockFork).toHaveBeenCalledTimes(1);
    expect(mockFork).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'a2' }));
    expect(quotes('fork-1')).toEqual(['about a3', 'more of it']);

    rerender(false);
    await ask('a3', 'the finished answer');
    expect(mockFork).toHaveBeenLastCalledWith(expect.objectContaining({ messageId: 'a3' }));
  });

  it('asks to wait for the first answer, with nothing to copy before it', async () => {
    mockLatest = 'a1';
    const { ask, showToast } = setup({ isSubmitting: true });
    expect(await ask('a1')).toBe(false);
    expect(mockFork).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'com_ui_side_chat_ask_wait' }),
    );
  });

  it('opens nothing for a reader who has left the chat meanwhile', async () => {
    const { ask, shown, store, showToast } = setup();
    mockFork.mockImplementation(async () => {
      store.set(sideChatBesideAtom, { conversationId: 'conversation-2' });
      return { conversation: { conversationId: 'late' }, messages: [] };
    });
    expect(await ask('a1')).toBe(false);
    expect(shown()).toBeUndefined();
    expect(showToast).not.toHaveBeenCalled();
  });

  it.each([
    [429, 'com_ui_fork_error_rate_limit'],
    [500, 'com_ui_side_chat_ask_error'],
  ])('explains a refused fork: %s', async (status, message) => {
    const { ask, shown, store, showToast } = setup();
    mockFork.mockRejectedValue({ status });
    expect(await ask('a1')).toBe(false);
    expect(shown()).toBeUndefined();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message }));
    expect(store.get(sideChatRequestAtom)).toBeNull();
  });
});
