import { useMutation } from '@tanstack/react-query';
import { MutationKeys, dataService } from 'librechat-data-provider';
import type { CodeApprovalMode, TCodeApprovalModeResponse } from 'librechat-data-provider';
import type { UseMutationOptions } from '@tanstack/react-query';

export type CodeApprovalModeVariables = { conversationId: string; mode: CodeApprovalMode };

/** The save still in flight per conversation; each later pick is sent only after it settles. */
const pending = new Map<string, Promise<unknown>>();

/**
 * Sends one conversation's picks in the order they were made, so the server keeps the last one
 * even when an earlier request is slow. A failed save does not hold back the next pick.
 */
function saveInOrder({
  conversationId,
  mode,
}: CodeApprovalModeVariables): Promise<TCodeApprovalModeResponse> {
  const previous = pending.get(conversationId) ?? Promise.resolve();
  const save = previous
    .catch(() => undefined)
    .then(() => dataService.setCodeApprovalMode(conversationId, { mode }));
  pending.set(conversationId, save);
  const release = () => {
    if (pending.get(conversationId) === save) pending.delete(conversationId);
  };
  save.then(release, release);
  return save;
}

/**
 * Stores the code approval mode picked for a saved conversation. A response that is running
 * reads it before its next gated action, and a reload opens on it.
 */
export const useCodeApprovalModeMutation = (
  options?: UseMutationOptions<TCodeApprovalModeResponse, unknown, CodeApprovalModeVariables>,
) =>
  useMutation<TCodeApprovalModeResponse, unknown, CodeApprovalModeVariables>({
    mutationKey: [MutationKeys.setCodeApprovalMode],
    mutationFn: saveInOrder,
    ...options,
  });
