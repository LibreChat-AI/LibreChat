import { useContext, useMemo } from 'react';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { useGetStartupConfig } from '~/data-provider';
import { useHasAccess, AuthContext } from '~/hooks';

/**
 * Hook to determine if the Agent Marketplace should be shown.
 * Consolidates the logic for checking:
 * - Auth readiness (avoid race conditions)
 * - Access to Agents permission
 * - Access to Marketplace permission
 *
 * @returns Whether the Agent Marketplace should be displayed
 */
export default function useShowMarketplace(): boolean {
  const authContext = useContext(AuthContext);

  const hasAccessToAgents = useHasAccess({
    permissionType: PermissionTypes.AGENTS,
    permission: Permissions.USE,
  });

  const hasAccessToMarketplace = useHasAccess({
    permissionType: PermissionTypes.MARKETPLACE,
    permission: Permissions.USE,
  });

  // Check if auth is ready (avoid race conditions)
  const authReady = useMemo(
    () =>
      authContext?.isAuthenticated !== undefined &&
      (authContext?.isAuthenticated === false || authContext?.user !== undefined),
    [authContext?.isAuthenticated, authContext?.user],
  );

  /** The v1 marketplace lists only agents; v2 lists prompts, skills and servers too, so agent access is not required. */
  const { data: config } = useGetStartupConfig();
  const agentsRequired = config?.marketplaceV2 !== true;
  return authReady && hasAccessToMarketplace && (hasAccessToAgents || !agentsRequired);
}
