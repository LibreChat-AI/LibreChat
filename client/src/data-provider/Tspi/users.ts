import { QueryKeys, dataService } from 'librechat-data-provider';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  TTspiAdminUser,
  TTspiAdminUserUpdate,
  TTspiAdminUsersResponse,
  TTspiAdminUserMutation,
} from 'librechat-data-provider';
import type { QueryObserverResult } from '@tanstack/react-query';

export const useTspiAdminUsersQuery = (
  enabled = true,
): QueryObserverResult<TTspiAdminUsersResponse> =>
  useQuery<TTspiAdminUsersResponse>([QueryKeys.tspiAdminUsers], dataService.getTspiAdminUsers, {
    enabled,
    retry: false,
    refetchOnWindowFocus: false,
  });

/** Replace one row in the cached list so the table updates without a refetch. */
function useReplaceUser() {
  const queryClient = useQueryClient();
  return (user: TTspiAdminUser) =>
    queryClient.setQueryData<TTspiAdminUsersResponse>([QueryKeys.tspiAdminUsers], (current) =>
      current
        ? { ...current, users: current.users.map((u) => (u.id === user.id ? user : u)) }
        : current,
    );
}

export const useUpdateTspiAdminUserMutation = () => {
  const replaceUser = useReplaceUser();
  return useMutation<
    TTspiAdminUserMutation,
    unknown,
    { userId: string; update: TTspiAdminUserUpdate }
  >(({ userId, update }) => dataService.updateTspiAdminUser(userId, update), {
    onSuccess: (data) => replaceUser(data.user),
  });
};

export const useSetTspiAdminUserActiveMutation = () => {
  const replaceUser = useReplaceUser();
  return useMutation<TTspiAdminUserMutation, unknown, { userId: string; active: boolean }>(
    ({ userId, active }) => dataService.setTspiAdminUserActive(userId, active),
    { onSuccess: (data) => replaceUser(data.user) },
  );
};

export const useDeleteTspiAdminUserMutation = () => {
  const queryClient = useQueryClient();
  return useMutation<{ message: string }, unknown, { userId: string }>(
    ({ userId }) => dataService.deleteTspiAdminUser(userId),
    {
      onSuccess: (_data, { userId }) =>
        queryClient.setQueryData<TTspiAdminUsersResponse>([QueryKeys.tspiAdminUsers], (current) =>
          current ? { ...current, users: current.users.filter((u) => u.id !== userId) } : current,
        ),
    },
  );
};
