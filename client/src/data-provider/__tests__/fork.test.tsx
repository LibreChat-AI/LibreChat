import React from 'react';
import { Provider } from 'jotai';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { dataService, Constants, QueryKeys } from 'librechat-data-provider';
import { useBranchRecall, useBranchTailGetter } from '@librechat/chat/react';
import type { TMessage, TConversation } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { useForkConvoMutation } from '../mutations';
import { branchMemory } from '~/utils/branch';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService, forkConversation: jest.fn() } };
});

it('continues a fork on the selected edit and reply, including after reopening', async () => {
  const client = new QueryClient();
  const conversationId = 'copy';
  const messages = [
    ['first', Constants.NO_PARENT],
    ['edit', Constants.NO_PARENT],
    ['reply', 'first'],
    ['retry', 'first'],
    ['again', 'first'],
  ].map(
    ([messageId, parentMessageId]) => ({ conversationId, messageId, parentMessageId }) as TMessage,
  );
  const response = {
    conversation: { conversationId } as TConversation,
    messages,
    targetMessageId: 'reply',
  };
  jest.mocked(dataService.forkConversation).mockResolvedValue(response);
  function wrapper({ children }: { children: ReactNode }) {
    return (
      <Provider>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </Provider>
    );
  }
  const visit = () =>
    renderHook(
      () => {
        const fork = useForkConvoMutation();
        const tail = useBranchTailGetter(conversationId, conversationId);
        useBranchRecall({
          conversationId,
          messages: client.getQueryData<TMessage[]>([QueryKeys.messages, conversationId]) ?? null,
          isFetching: false,
          isSubmitting: false,
          memory: branchMemory,
        });
        return { fork, tail };
      },
      { wrapper },
    );
  const first = visit();
  await act(async () => {
    await first.result.current.fork.mutateAsync({
      conversationId: 'original',
      messageId: 'source',
    });
  });
  first.rerender();
  expect(first.result.current.tail()?.messageId).toBe('reply');
  first.unmount();
  expect(visit().result.current.tail()?.messageId).toBe('reply');
});
