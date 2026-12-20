import type { UseColumnBranch } from '@librechat/chat/components';
import { useBranchMessageMutation } from '~/data-provider';

/** Branches the conversation from one agent's column through this app's server. */
export const useColumnBranch: UseColumnBranch = (conversationId, outcome) => {
  const { mutate, isLoading } = useBranchMessageMutation(conversationId, outcome);
  return { branch: mutate, pending: isLoading };
};
