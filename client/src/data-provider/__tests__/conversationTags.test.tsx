import { createElement } from 'react';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TConversationTag } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { useConversationTagMutation } from '../mutations';
import { useConversationTagsQuery } from '../queries';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getConversationTags: jest.fn(),
      createConversationTag: jest.fn(),
    },
  };
});

const bookmark = (tag: string, position: number): TConversationTag => ({
  _id: tag,
  user: 'user-1',
  tag,
  position,
  count: 1,
  createdAt: '',
  updatedAt: '',
});

describe('useConversationTagMutation', () => {
  it('reads the bookmark list again instead of building one that never loaded', async () => {
    const stored = [bookmark('work', 0)];
    jest
      .mocked(dataService.getConversationTags)
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockImplementation(async () => [...stored]);
    jest.mocked(dataService.createConversationTag).mockImplementation(async () => {
      stored.push(bookmark('travel', 1));
      return stored[1];
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    const { result } = renderHook(
      () => ({
        list: useConversationTagsQuery(),
        create: useConversationTagMutation({ context: 'test' }),
      }),
      {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client: queryClient }, children),
      },
    );
    await waitFor(() => expect(result.current.list.isError).toBe(true));

    await act(async () => {
      await result.current.create.mutateAsync({ tag: 'travel' });
    });

    await waitFor(() =>
      expect(
        queryClient
          .getQueryData<TConversationTag[]>([QueryKeys.conversationTags])
          ?.map((item) => item.tag),
      ).toEqual(['work', 'travel']),
    );
  });
});
