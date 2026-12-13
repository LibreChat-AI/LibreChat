import { QueryKeys, dataService } from 'librechat-data-provider';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { TTspiKnowledgeItem, TTspiUploadReceipt } from 'librechat-data-provider';
import type { QueryObserverResult, UseMutationResult } from '@tanstack/react-query';

type TMyKnowledge = { items: TTspiKnowledgeItem[] };

const IN_PROGRESS = new Set(['queued', 'processing']);

/** The user's own knowledge uploads; polls while one is still being read. */
export const useTspiMyKnowledgeQuery = (enabled = true): QueryObserverResult<TMyKnowledge> =>
  useQuery<TMyKnowledge>([QueryKeys.tspiMyKnowledge], dataService.getTspiMyKnowledge, {
    enabled,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: (data) =>
      data?.items.some((item) => IN_PROGRESS.has(item.stage)) ? 5000 : false,
  });

/** Upload one knowledge document from the side panel, then refresh the list. */
export const useUploadTspiKnowledgeMutation = (): UseMutationResult<
  TTspiUploadReceipt,
  unknown,
  FormData
> => {
  const queryClient = useQueryClient();
  return useMutation<TTspiUploadReceipt, unknown, FormData>(
    (form) => dataService.uploadTspiKnowledge(form),
    { onSuccess: () => queryClient.invalidateQueries([QueryKeys.tspiMyKnowledge]) },
  );
};
