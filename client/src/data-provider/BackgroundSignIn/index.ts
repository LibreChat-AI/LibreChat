import { QueryKeys, dataService } from 'librechat-data-provider';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { TBackgroundSignInStatus } from 'librechat-data-provider';
import { useGetStartupConfig } from '~/data-provider/Endpoints';
import { useAuthContext } from '~/hooks/AuthContext';

/** Keyed by account, so one user's status is never shown to the next one in this browser. */
function useStatusKey() {
  const { user } = useAuthContext();
  return [QueryKeys.backgroundSignIn, user?.id ?? ''];
}

/** Asks nothing while the deployment has this turned off. */
export function useBackgroundSignInQuery(enabled = true) {
  const { isAuthenticated } = useAuthContext();
  const { data: startupConfig } = useGetStartupConfig();
  const offered = startupConfig?.backgroundSignIn === true;
  return useQuery<TBackgroundSignInStatus>(
    useStatusKey(),
    () => dataService.getBackgroundSignIn(),
    { enabled: enabled && offered && isAuthenticated, retry: false, refetchOnWindowFocus: false },
  );
}

/** Leaves for the identity provider, which returns to `returnTo`. */
export function useStartBackgroundSignIn() {
  return useMutation((returnTo: string) => dataService.startBackgroundSignIn(returnTo), {
    onSuccess: ({ url }) => window.location.assign(url),
  });
}

export function useRemoveBackgroundSignIn() {
  const queryClient = useQueryClient();
  const key = useStatusKey();
  return useMutation(() => dataService.removeBackgroundSignIn(), {
    onSettled: () => queryClient.invalidateQueries(key),
  });
}
