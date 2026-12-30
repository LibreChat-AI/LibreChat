import { useEffect, useMemo } from 'react';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  TProjectChatMessagesResponse,
  TShareProjectChatRequest,
  TProjectChatListResponse,
  TStopProjectChatRequest,
  TProjectChatListItem,
  TProjectChatStatus,
  TProjectChat,
} from 'librechat-data-provider';
import type {
  QueryClient,
  UseMutationResult,
  QueryObserverResult,
  UseInfiniteQueryResult,
} from '@tanstack/react-query';
import useProjectsAccess from '~/hooks/Roles/useProjectsAccess';

/** What sharing a chat with its project would include, and how it is shared now. */
export const useProjectChatStatusQuery = (
  conversationId: string,
  { targetMessageId, enabled = true }: { targetMessageId?: string; enabled?: boolean } = {},
): QueryObserverResult<TProjectChatStatus, unknown> => {
  const { canUse } = useProjectsAccess();
  return useQuery<TProjectChatStatus>(
    [QueryKeys.projectChatStatus, conversationId, targetMessageId],
    () => dataService.getProjectChatStatus(conversationId, targetMessageId),
    {
      cacheTime: 0,
      refetchOnWindowFocus: false,
      enabled: canUse && enabled && conversationId !== '',
    },
  );
};

/** The chats members share with a project, newest first, each once. A page can be empty although
 *  more follow, when its chats are gone and their rows are not; those are passed over. */
export const useProjectChatsQuery = (
  projectId: string,
  enabled = true,
): UseInfiniteQueryResult<TProjectChatListResponse, unknown> & {
  chats: TProjectChatListItem[];
  /** No chat yet, but there may still be one. */
  isPending: boolean;
} => {
  const { canUse } = useProjectsAccess();
  const query = useInfiniteQuery<TProjectChatListResponse>({
    queryKey: [QueryKeys.projectChats, projectId],
    queryFn: ({ pageParam }) => dataService.listProjectChats(projectId, pageParam?.toString()),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    refetchOnMount: true,
    enabled: canUse && enabled && projectId !== '',
  });
  const pages = query.data?.pages;
  const { hasNextPage, isFetching, isError, fetchNextPage } = query;
  const isSkipping = hasNextPage === true && pages?.[pages.length - 1]?.chats.length === 0;
  useEffect(() => {
    if (isSkipping && !isFetching && !isError) {
      void fetchNextPage();
    }
    /** `pages` too: a quick answer never shows as fetching in between. */
  }, [pages, isSkipping, isFetching, isError, fetchNextPage]);
  const chats = useMemo(() => {
    const listed = new Map<string, TProjectChatListItem>();
    for (const page of pages ?? []) {
      for (const chat of page.chats) {
        listed.set(chat.chatId, chat);
      }
    }
    return [...listed.values()];
  }, [pages]);
  return { ...query, chats, isPending: query.isLoading || (isSkipping && chats.length === 0) };
};

/** One shared chat as a member reads it. It is asked for on every visit: the author may have
 *  updated or ended it, or the reader may have lost the project. */
export const useProjectChatQuery = (
  projectId = '',
  chatId = '',
  enabled = true,
): QueryObserverResult<TProjectChatMessagesResponse, unknown> =>
  useQuery<TProjectChatMessagesResponse>(
    [QueryKeys.projectChat, projectId, chatId],
    () => dataService.getProjectChat(projectId, chatId),
    {
      cacheTime: 0,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      enabled: enabled && projectId !== '' && chatId !== '',
    },
  );

const refresh = (client: QueryClient): void => {
  void client.invalidateQueries([QueryKeys.projectChats]);
  void client.invalidateQueries([QueryKeys.projectChatStatus]);
};

/** Shares a chat with its project, or brings the shared one up to date. */
export const useShareProjectChatMutation = (): UseMutationResult<
  TProjectChat,
  unknown,
  TShareProjectChatRequest
> => {
  const client = useQueryClient();
  return useMutation(dataService.shareProjectChat, { onSettled: () => refresh(client) });
};

export const useStopProjectChatMutation = (): UseMutationResult<
  { chatId: string },
  unknown,
  TStopProjectChatRequest
> => {
  const client = useQueryClient();
  return useMutation(dataService.stopProjectChat, { onSettled: () => refresh(client) });
};
