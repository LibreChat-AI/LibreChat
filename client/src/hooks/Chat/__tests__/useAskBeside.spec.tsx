import React from 'react';
import { Provider, createStore } from 'jotai';
import { ToastContext } from '@librechat/client';
import { act, renderHook } from '@testing-library/react';
import { QueryKeys, ForkOptions } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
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
jest.mock('~/hooks/useLocalize', () => ({ __esModule: true, default: () => (key: string) => key }));

const CHAT = 'conversation-1';
/** Two branches from the first answer: `a` then `b`, and `a` then `other`. */
const messages = [
  { messageId: 'root', parentMessageId: '00000000-0000-0000-0000-000000000000' },
  { messageId: 'a', parentMessageId: 'root' },
  { messageId: 'other', parentMessageId: 'a' },
  { messageId: 'b', parentMessageId: 'a' },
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
  const { result } = renderHook(
    () => useAskBeside({ conversationId: CHAT, enabled, isSubmitting }),
    { wrapper },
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
  return { ask, shown, store, quotes, result, showToast };
}

describe('useAskBeside', () => {
  beforeEach(() => {
    let made = 0;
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

  it('opens a fork up to the message, with the passage as its quote', async () => {
    const { ask, shown, store, quotes } = setup();
    expect(await ask('a')).toBe(true);
    expect(mockFork).toHaveBeenCalledWith({
      messageId: 'a',
      conversationId: CHAT,
      option: ForkOptions.DIRECT_PATH,
    });
    expect(shown()).toBe('fork-1');
    expect(quotes('fork-1')).toEqual(['about a']);
    expect(quotes(CHAT)).toEqual([]);
    expect(store.get(sideChatRequestAtom)).toBeNull();
  });

  it('goes on in the open side chat only about messages it holds', async () => {
    const { ask, shown, quotes } = setup();
    await ask('b');
    await ask('a');
    await ask('a');
    expect(mockFork).toHaveBeenCalledTimes(1);
    expect(quotes('fork-1')).toEqual(['about b', 'about a']);

    /** On another branch, so the side chat has never seen it. */
    await ask('other');
    expect(mockFork).toHaveBeenCalledTimes(2);
    expect(shown()).toBe('fork-2');
    expect(quotes('fork-2')).toEqual(['about other']);
  });

  it('says when the open side chat can take no more quotes', async () => {
    const { ask, quotes, showToast } = setup();
    for (let i = 0; i < 10; i++) {
      await ask('a', `passage ${i}`);
    }
    expect(await ask('a', 'one too many')).toBe(false);
    expect(quotes('fork-1')).toHaveLength(10);
    expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'com_ui_quote_limit' }),
    );
  });

  it('forks again once the side chat was closed', async () => {
    const { ask, store } = setup();
    await ask('a');
    act(() => store.set(sideChatAtom, null));
    await ask('a');
    expect(mockFork).toHaveBeenCalledTimes(2);
  });

  it('asks to wait for an answer still being written, and not for the ones before it', async () => {
    const { ask, showToast } = setup({ isSubmitting: true });
    expect(await ask('b')).toBe(false);
    expect(mockFork).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'com_ui_side_chat_ask_wait' }),
    );
    expect(await ask('a')).toBe(true);
  });

  it('opens nothing for a reader who has left the chat meanwhile', async () => {
    const { ask, shown, store, showToast } = setup();
    mockFork.mockImplementation(async () => {
      store.set(sideChatBesideAtom, { conversationId: 'conversation-2' });
      return { conversation: { conversationId: 'late' }, messages: [] };
    });
    expect(await ask('a')).toBe(false);
    expect(shown()).toBeUndefined();
    expect(showToast).not.toHaveBeenCalled();
  });

  it.each([
    [429, 'com_ui_fork_error_rate_limit'],
    [500, 'com_ui_side_chat_ask_error'],
  ])('explains a refused fork: %s', async (status, message) => {
    const { ask, shown, store, showToast } = setup();
    mockFork.mockRejectedValue({ status });
    expect(await ask('a')).toBe(false);
    expect(shown()).toBeUndefined();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message }));
    expect(store.get(sideChatRequestAtom)).toBeNull();
  });
});
