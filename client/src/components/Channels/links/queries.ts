import { isAxiosError } from 'axios';
import { MutationKeys, QueryKeys, dataService } from 'librechat-data-provider';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ChannelProviderLink,
  ChannelLinkProvider,
  ChannelLinksSummary,
} from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';

const summaryKey = (principal: string) => [QueryKeys.channelLinksSummary, principal];
const pageKey = (principal: string, provider: ChannelLinkProvider) => [
  QueryKeys.channelProviderLinks,
  principal,
  provider,
];

export function useLinksSummary(principal: string) {
  return useQuery<ChannelLinksSummary>(summaryKey(principal), dataService.getChannelLinksSummary, {
    enabled: principal !== '',
    retry: false,
  });
}

export function useProviderLinks(
  principal: string,
  provider: ChannelLinkProvider,
  enabled: boolean,
) {
  return useInfiniteQuery(
    pageKey(principal, provider),
    ({ pageParam }: { pageParam?: string }) =>
      dataService.getChannelProviderLinks(provider, pageParam),
    { enabled, retry: false, getNextPageParam: (page) => page.nextCursor ?? undefined },
  );
}

const status = (error: unknown) => (isAxiosError(error) ? error.response?.status : undefined);

/** A failure the reader can act on: a changed link, a rate limit, or anything else. */
export function failureLabel(
  error: unknown,
  fallback: TranslationKeys = 'com_ui_channel_link_error',
): TranslationKeys {
  if (status(error) === 409) return 'com_ui_channel_link_changed';
  if (status(error) === 429) return 'com_ui_channel_links_rate_limited';
  return fallback;
}

/**
 * Both writes settle by rereading the provider page and the summary, so the server value wins.
 * A rate limit is the one failure that proves nothing changed and would refuse a reread too.
 * Both outcomes wait for the reread, so the mutation stays loading and no row is offered again
 * with a revision the reread is about to replace.
 *
 * Removing a link also removes the user's stored sign-in, so its status is read again too. No row
 * depends on that, so nothing waits for it.
 */
function useReconcile(principal: string, provider: ChannelLinkProvider) {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries([QueryKeys.backgroundSignIn]);
    return Promise.all([
      queryClient.invalidateQueries(pageKey(principal, provider)),
      queryClient.invalidateQueries(summaryKey(principal)),
    ]);
  };
}

export function useRevokeLink(principal: string, provider: ChannelLinkProvider) {
  const reconcile = useReconcile(principal, provider);
  return useMutation({
    mutationKey: [MutationKeys.revokeChannelProviderLink, principal, provider],
    mutationFn: (link: ChannelProviderLink) =>
      dataService.revokeChannelProviderLink(provider, link.linkId, link.revision),
    onSuccess: () => reconcile(),
    onError: async (error) => {
      if (status(error) !== 429) await reconcile();
    },
  });
}

export function useRevokeAll(principal: string, provider: ChannelLinkProvider) {
  const reconcile = useReconcile(principal, provider);
  return useMutation({
    mutationKey: [MutationKeys.revokeChannelProviderLinks, principal, provider],
    mutationFn: (expected: number) => dataService.revokeChannelProviderLinks(provider, expected),
    onSuccess: () => reconcile(),
    onError: async (error) => {
      if (status(error) !== 429) await reconcile();
    },
  });
}
