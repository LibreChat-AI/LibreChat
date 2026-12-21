import { QueryKeys, dataService } from 'librechat-data-provider';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  TTspiWebDomain,
  TTspiWebDomainAdd,
  TTspiWebDomainUpdate,
  TTspiWebDomainsResponse,
} from 'librechat-data-provider';
import type { QueryObserverResult, UseMutationResult } from '@tanstack/react-query';

/** The sites the TSPI web evidence search may return (doctors and knowledge reviewers). */
export const useTspiWebDomainsQuery = (
  enabled = true,
): QueryObserverResult<TTspiWebDomainsResponse> =>
  useQuery<TTspiWebDomainsResponse>([QueryKeys.tspiWebDomains], dataService.getTspiWebDomains, {
    enabled,
    retry: false,
    refetchOnWindowFocus: false,
  });

/**
 * The first change can copy the server defaults into the list and changes which sites are in use,
 * so every mutation refetches the whole answer rather than patching one row.
 */
function useRefetchDomains() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries([QueryKeys.tspiWebDomains]);
}

export const useAddTspiWebDomainMutation = (): UseMutationResult<
  TTspiWebDomain,
  unknown,
  TTspiWebDomainAdd
> => {
  const refetch = useRefetchDomains();
  return useMutation<TTspiWebDomain, unknown, TTspiWebDomainAdd>(
    (body) => dataService.addTspiWebDomain(body),
    { onSuccess: refetch },
  );
};

export const useUpdateTspiWebDomainMutation = (): UseMutationResult<
  TTspiWebDomain,
  unknown,
  { domain: string; update: TTspiWebDomainUpdate }
> => {
  const refetch = useRefetchDomains();
  return useMutation<TTspiWebDomain, unknown, { domain: string; update: TTspiWebDomainUpdate }>(
    ({ domain, update }) => dataService.updateTspiWebDomain(domain, update),
    { onSuccess: refetch },
  );
};
