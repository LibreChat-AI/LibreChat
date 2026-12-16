import { useQuery } from '@tanstack/react-query';
import { QueryKeys, dataService } from 'librechat-data-provider';
import type {
  TInsightsParams,
  TInsightsResponse,
  TInsightsAccessResponse,
  TInsightsSelectionResponse,
  TInsightsConversationsParams,
  TInsightsConversationsResponse,
} from 'librechat-data-provider';
import type { QueryObserverResult, UseQueryOptions } from '@tanstack/react-query';

export const useInsightsQuery = (
  params: TInsightsParams,
  config?: UseQueryOptions<TInsightsResponse | TInsightsSelectionResponse>,
): QueryObserverResult<TInsightsResponse | TInsightsSelectionResponse> =>
  useQuery<TInsightsResponse | TInsightsSelectionResponse>(
    [QueryKeys.insights, params],
    () => dataService.getInsights(params),
    {
      keepPreviousData: true,
      refetchOnWindowFocus: false,
      ...config,
    },
  );

export const useInsightsConversationsQuery = (
  params: TInsightsConversationsParams,
  config?: UseQueryOptions<TInsightsConversationsResponse>,
): QueryObserverResult<TInsightsConversationsResponse> =>
  useQuery<TInsightsConversationsResponse>(
    [QueryKeys.insightsConversations, params],
    () => dataService.getInsightsConversations(params),
    {
      keepPreviousData: true,
      refetchOnWindowFocus: false,
      ...config,
    },
  );

export const useInsightsAccessQuery = (
  userId?: string,
  config?: UseQueryOptions<TInsightsAccessResponse>,
): QueryObserverResult<TInsightsAccessResponse> =>
  useQuery<TInsightsAccessResponse>(
    [QueryKeys.insightsAccess, userId ?? 'anonymous'],
    () => dataService.getInsightsAccess(),
    {
      retry: false,
      staleTime: 60_000,
      refetchOnWindowFocus: false,
      ...config,
    },
  );
