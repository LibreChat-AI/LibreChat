import { Skeleton } from '@librechat/client';
import { Navigate, useLocation, useParams } from 'react-router-dom';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import MarketplaceV1, { MarketplaceHostProvider } from './Marketplace';
import { useGetStartupConfig, useGetRole } from '~/data-provider';
import { TableSkeletons } from '~/components/Workspace/Skeletons';
import { MARKETPLACE_PATH } from '~/components/Workspace/paths';
import Marketplace from '~/components/Marketplace/Marketplace';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import WorkspaceShell from '~/components/Workspace/Shell';
import { SidePanelGroup } from '~/components/SidePanel';
import Review from '~/components/Marketplace/Review';
import Detail from '~/components/Marketplace/Detail';
import { useAuthContext } from '~/hooks/AuthContext';
import useLoadFailure from '~/hooks/useLoadFailure';
import { useHasAccess, useLocalize } from '~/hooks';
import LoadError from '~/components/ui/LoadError';

/** v1 category pages that name no category filter of their own. */
const UNFILTERED = new Set(['all', 'promoted']);

function Shell({
  children,
  trigger = true,
}: {
  children: React.ReactNode;
  /** A page with a heading of its own puts the sidebar trigger beside it instead. */
  trigger?: boolean;
}) {
  const small = useDrawerViewport();
  return (
    <div className="bg-surface-canvas relative flex w-full grow overflow-hidden">
      <SidePanelGroup>
        <MarketplaceHostProvider>
          <main className="flex h-full min-w-0 flex-col overflow-hidden">
            {small && trigger && <OpenSidebar />}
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
  const startup = useGetStartupConfig();
  const { data: config, isLoading } = startup;
  const { user, roles } = useAuthContext();
  const roleLoaded = user?.role != null && roles?.[user.role] != null;
  /** The same query the auth context runs, read here for its failure so the page can offer a retry. */
  const role = useGetRole(user?.role ?? '', { enabled: false });
  const allowed = useHasAccess({
    permissionType: PermissionTypes.MARKETPLACE,
    permission: Permissions.USE,
  });
  const configFailure = useLoadFailure(startup);
  const roleFailure = useLoadFailure(role, user?.role);

  /** Without the startup config neither marketplace can be chosen: offer a retry, not a blank page. */
  if (configFailure && config == null) {
    return (
      <Shell>
        <LoadError
          title={localize('com_marketplace_error_load')}
          failure={configFailure}
          className="min-h-0 flex-1"
        />
      </Shell>
    );
  }
  /** With v2 off the role does not matter: v1 is chosen as soon as the flag is known. */
  if (config != null && config.marketplaceV2 !== true) {
    return slug ? <Navigate to={MARKETPLACE_PATH} replace /> : <MarketplaceV1 />;
  }
  /** v2 needs the role to decide access; a failed role load offers a retry, not a skeleton forever. */
  if (config != null && !roleLoaded && roleFailure) {
    return (
      <Shell>
        <LoadError
          title={localize('com_marketplace_error_load')}
          failure={roleFailure}
          retryDelaysMs={config.interface?.marketplace?.retryDelaysMs}
          className="min-h-0 flex-1"
        />
      </Shell>
    );
  }
  /** Until the role is loaded access reads as denied, so a hard reload would fall back to v1. */
  if (isLoading || config == null || !roleLoaded) {
    return (
      /* Neutral until the route is known, so neither marketplace flashes in first. */
      <div className="bg-surface-canvas flex w-full grow flex-col" aria-busy="true">
        <span className="sr-only" role="status">
          {localize('com_ui_loading')}
        </span>
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-4 md:px-6">
          <Skeleton className="h-7 w-48" />
          <Skeleton className="h-9 w-full" />
          <TableSkeletons listing />
        </div>
      </div>
    );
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
  if (slug) {
    return (
      <Shell trigger={false}>
        <Detail />
      </Shell>
    );
  }
  return (
    <MarketplaceHostProvider>
      <WorkspaceShell section="marketplace" title={localize('com_marketplace_title')}>
        <Marketplace />
      </WorkspaceShell>
    </MarketplaceHostProvider>
  );
}
