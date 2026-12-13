import { Alert, Button } from '@librechat/client';
import { Navigate, useLocation, useParams } from 'react-router-dom';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import MarketplaceV1, { MarketplaceHostProvider } from './Marketplace';
import { MARKETPLACE_PATH } from '~/components/Workspace/paths';
import Marketplace from '~/components/Marketplace/Marketplace';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { SidePanelGroup } from '~/components/SidePanel';
import { useGetStartupConfig } from '~/data-provider';
import Review from '~/components/Marketplace/Review';
import Detail from '~/components/Marketplace/Detail';
import { useAuthContext } from '~/hooks/AuthContext';
import { useHasAccess, useLocalize } from '~/hooks';

/** v1 category pages that name no category filter of their own. */
const UNFILTERED = new Set(['all', 'promoted']);

function Shell({ children }: { children: React.ReactNode }) {
  const small = useDrawerViewport();
  return (
    <div className="bg-surface-canvas relative flex w-full grow overflow-hidden">
      <SidePanelGroup>
        <MarketplaceHostProvider>
          <main className="flex h-full min-w-0 flex-col overflow-hidden">
            {small && <OpenSidebar />}
            {children}
          </main>
        </MarketplaceHostProvider>
      </SidePanelGroup>
    </div>
  );
}

/**
 * Every `/workspace/marketplace` address. With the startup flag on and the role allowed it is
 * Marketplace v2: `/review` is the moderation queue, `/l/:slug` a listing, and a v1
 * `/:category` becomes the `category` filter of the browse page. Otherwise it is the v1 page,
 * unchanged.
 */
export default function MarketplaceRoute() {
  const { slug, category } = useParams();
  const location = useLocation();
  const localize = useLocalize();
  const { data: config, isLoading, isError, refetch } = useGetStartupConfig();
  const { user, roles } = useAuthContext();
  const roleLoaded = user?.role != null && roles?.[user.role] != null;
  const allowed = useHasAccess({
    permissionType: PermissionTypes.MARKETPLACE,
    permission: Permissions.USE,
  });

  /** Without the startup config neither marketplace can be chosen: offer a retry, not a blank page. */
  if (isError && config == null) {
    return (
      <Shell>
        <div className="p-4">
          <Alert variant="error">
            <span>{localize('com_marketplace_error_load')}</span>
            <Button variant="outline" size="sm" className="ms-3" onClick={() => refetch()}>
              {localize('com_ui_retry')}
            </Button>
          </Alert>
        </div>
      </Shell>
    );
  }
  /** Until the role is loaded access reads as denied, so a hard reload would fall back to v1. */
  if (isLoading || config == null || !roleLoaded) {
    return null;
  }
  if (config.marketplaceV2 !== true || !allowed) {
    return slug ? <Navigate to={MARKETPLACE_PATH} replace /> : <MarketplaceV1 />;
  }
  if (category === 'review') {
    return <Review />;
  }
  if (category != null) {
    const next = new URLSearchParams(location.search);
    /* v1 category addresses only ever listed agents, so the Agents tab stays selected for them;
       Top Picks lands on the unfiltered page instead, where the promoted rail is. */
    if (!next.has('kind') && category !== 'promoted') {
      next.set('kind', 'agent');
    }
    if (!UNFILTERED.has(category)) {
      next.set('category', category);
    }
    const search = next.toString();
    return <Navigate to={`${MARKETPLACE_PATH}${search ? `?${search}` : ''}`} replace />;
  }
  return <Shell>{slug ? <Detail /> : <Marketplace />}</Shell>;
}
