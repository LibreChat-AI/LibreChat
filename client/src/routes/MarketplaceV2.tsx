import { Navigate, useParams } from 'react-router-dom';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { MARKETPLACE_PATH } from '~/components/Workspace/paths';
import Marketplace from '~/components/Marketplace/Marketplace';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { SidePanelGroup } from '~/components/SidePanel';
import { useGetStartupConfig } from '~/data-provider';
import Detail from '~/components/Marketplace/Detail';
import { useAuthContext } from '~/hooks/AuthContext';
import { useHasAccess } from '~/hooks';

/**
 * Marketplace v2, mounted beside the v1 page. It exists only when the server reports the
 * marketplace on and the role may use it; otherwise it hands back to the v1 page.
 */
export default function MarketplaceV2Route() {
  const { slug } = useParams();
  const { data: config, isLoading } = useGetStartupConfig();
  const allowed = useHasAccess({
    permissionType: PermissionTypes.MARKETPLACE,
    permission: Permissions.USE,
  });
  const small = useDrawerViewport();
  const { user, roles } = useAuthContext();
  /** Until the role is loaded access reads as denied, so a hard reload would bounce to v1. */
  const roleLoaded = user?.role != null && roles?.[user.role] != null;

  if (isLoading || config == null || !roleLoaded) {
    return null;
  }
  if (config.marketplaceV2 !== true || !allowed) {
    return <Navigate to={MARKETPLACE_PATH} replace />;
  }

  return (
    <div className="bg-surface-canvas relative flex w-full grow overflow-hidden">
      <SidePanelGroup>
        <main className="flex h-full min-w-0 flex-col overflow-hidden">
          {small && <OpenSidebar />}
          {slug ? <Detail /> : <Marketplace />}
        </main>
      </SidePanelGroup>
    </div>
  );
}
