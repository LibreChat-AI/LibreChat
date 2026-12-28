import React from 'react';
import { renderHook } from '@testing-library/react';
import { LocalStorageKeys, QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TConversation } from 'librechat-data-provider';
import useChatTitle from '../useChatTitle';

jest.mock('~/hooks', () => ({ useLocalize: () => () => 'New chat' }));

const chat = (conversationId: string, title: string) =>
  ({ conversationId, title }) as TConversation;

function mount(initialProps: Parameters<typeof useChatTitle>[0], client = new QueryClient()) {
  return renderHook((props: Parameters<typeof useChatTitle>[0]) => useChatTitle(props), {
    initialProps,
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

describe('useChatTitle', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem(LocalStorageKeys.APP_TITLE, 'Acme');
    document.title = 'Acme';
  });

  it('names the new chat page, and an opened chat by its own title', () => {
    const { rerender } = mount({
      conversationId: 'new',
      conversation: chat('new', 'New Chat'),
      appTitle: 'Acme',
    });
    expect(document.title).toBe('New chat | Acme');

    /** The address moves first; the previous chat must not name the next one. */
    rerender({ conversationId: 'b', conversation: chat('a', 'Chat A'), appTitle: 'Acme' });
    expect(document.title).toBe('New chat | Acme');

    rerender({ conversationId: 'b', conversation: chat('b', 'Chat B'), appTitle: 'Acme' });
    expect(document.title).toBe('Chat B');
  });

  it('uses a generated title that has only reached the cache', () => {
    const client = new QueryClient();
    client.setQueryData([QueryKeys.conversation, 'a'], chat('a', 'Generated'));
    mount({ conversationId: 'a', conversation: chat('a', 'New Chat'), appTitle: 'Acme' }, client);

    expect(document.title).toBe('Generated');
  });
});
