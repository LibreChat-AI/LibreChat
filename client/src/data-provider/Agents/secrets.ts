import { dataService, QueryKeys } from 'librechat-data-provider';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AgentSecret,
  OwnAgentSecret,
  AgentSecretError,
  AgentSecretRequest,
  AgentSecretsResponse,
  SaveAgentSecretRequest,
  OwnAgentSecretsResponse,
  SaveOwnAgentSecretRequest,
} from 'librechat-data-provider';
import type { UseMutationResult } from '@tanstack/react-query';
import { retryTransientQuery } from '../retry';

/** The secrets of an agent, for its editors. No answer holds a value. */
export const useAgentSecretsQuery = (agentId: string, enabled = true, tool?: string) =>
  useQuery<AgentSecretsResponse>(
    [QueryKeys.agentSecrets, agentId, ...(tool == null ? [] : [tool])],
    () => dataService.getAgentSecrets(agentId, tool),
    { enabled: enabled && agentId !== '', retry: retryTransientQuery },
  );

function useSecretsRefresh() {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries([QueryKeys.agentSecrets]),
      queryClient.invalidateQueries([QueryKeys.ownAgentSecrets]),
    ]);
}

/** `cacheTime: 0`: what was sent is held no longer than the form that sent it. */
export function useSaveAgentSecret(): UseMutationResult<
  AgentSecret,
  AgentSecretError,
  SaveAgentSecretRequest & { create?: boolean }
> {
  const refresh = useSecretsRefresh();
  return useMutation(
    ({ create, ...secret }) =>
      create ? dataService.createAgentSecret(secret) : dataService.updateAgentSecret(secret),
    { onSettled: refresh, cacheTime: 0 },
  );
}

export function useDeleteAgentSecret(): UseMutationResult<void, unknown, AgentSecretRequest> {
  const refresh = useSecretsRefresh();
  return useMutation((secret) => dataService.deleteAgentSecret(secret), { onSettled: refresh });
}

/** What this person saved, or can save, for the secrets of one agent or, without one, of all. */
export const useOwnAgentSecretsQuery = (agentId?: string, enabled = true) =>
  useQuery<OwnAgentSecretsResponse>(
    [QueryKeys.ownAgentSecrets, agentId ?? null],
    () => dataService.getOwnAgentSecrets(agentId),
    { enabled, retry: retryTransientQuery },
  );

export function useSaveOwnAgentSecret(): UseMutationResult<
  OwnAgentSecret,
  AgentSecretError,
  SaveOwnAgentSecretRequest
> {
  const refresh = useSecretsRefresh();
  return useMutation((secret) => dataService.saveOwnAgentSecret(secret), {
    onSettled: refresh,
    cacheTime: 0,
  });
}

export function useDeleteOwnAgentSecret(): UseMutationResult<void, unknown, AgentSecretRequest> {
  const refresh = useSecretsRefresh();
  return useMutation((secret) => dataService.deleteOwnAgentSecret(secret), { onSettled: refresh });
}
