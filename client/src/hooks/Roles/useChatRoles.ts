import { useCallback, useContext } from 'react';
import { SystemRoles } from 'librechat-data-provider';
import { AuthContext } from '~/hooks/AuthContext';
import { useGetRole } from '~/data-provider';

export type ChatRoles = {
  /** The default role and the user's own are here, so a chat can be set up. */
  loaded: boolean;
  /** One of them could not be loaded, and nothing asks for it again by itself. */
  failed: boolean;
  /** Asks again for what could not be loaded. */
  retry: () => void;
};

/**
 * The roles a chat waits for before it is set up, since they decide what it may start with.
 * `AuthContextProvider` requests them; this only watches those requests.
 */
export default function useChatRoles(): ChatRoles {
  const auth = useContext(AuthContext);
  const own = auth?.user?.role || SystemRoles.USER;
  const base = useGetRole(SystemRoles.USER, { enabled: false });
  const mine = useGetRole(own, { enabled: false });
  const loaded = auth?.roles?.[SystemRoles.USER] != null && auth.roles[own] != null;
  const { isError: baseFailed, refetch: refetchBase } = base;
  const { isError: mineFailed, refetch: refetchMine } = mine;
  const retry = useCallback(() => {
    if (baseFailed) {
      void refetchBase();
    }
    if (mineFailed && own !== SystemRoles.USER) {
      void refetchMine();
    }
  }, [baseFailed, mineFailed, own, refetchBase, refetchMine]);
  return { loaded, failed: !loaded && (baseFailed || mineFailed), retry };
}
