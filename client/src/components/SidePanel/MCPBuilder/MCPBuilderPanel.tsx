import { useState, useRef, useMemo, useEffect, useId } from 'react';
import { Plus } from 'lucide-react';
import { useRecoilValue } from 'recoil';
import { useLocation, useSearchParams } from 'react-router-dom';
import { SystemRoles, PermissionTypes, Permissions } from 'librechat-data-provider';
import { Button, FilterInput, OGDialogTrigger, TooltipAnchor } from '@librechat/client';
import {
  useLocalize,
  useMCPServerManager,
  useHasAccess,
  useAuthContext,
  activateCatalog,
} from '~/hooks';
import { PanelFooter, PanelContent, PanelHeader, LoadError } from '~/components/ui';
import { INSIGHTS_PATH, isPagePath } from '~/components/Workspace/paths';
import { useWorkspace } from '~/components/Workspace/presentation';
import MCPConfigDialog from '~/components/MCP/MCPConfigDialog';
import MCPServerCardSkeleton from './MCPServerCardSkeleton';
import { useMCPRefresh } from '~/hooks/MCP/useMCPRefresh';
import MCPAdminSettings from './MCPAdminSettings';
import MCPServerDialog from './MCPServerDialog';
import MCPServerList from './MCPServerList';
import MCPServerPage from './Page/Page';
import { cn } from '~/utils';
import store from '~/store';

export default function MCPBuilderPanel() {
  const localize = useLocalize();
  const headingId = useId();
  const location = useLocation();
  /** The panel stays mounted while the sidebar is hidden (collapsed, mobile
   * drawer, or the insights route collapsing it), so only a visible panel
   * releases its catalog ahead of the background warmup schedule */
  const sidebarExpanded = useRecoilValue(store.sidebarExpanded);
  const workspace = useWorkspace();
  const panelVisible =
    workspace || (sidebarExpanded && !isPagePath(location.pathname, INSIGHTS_PATH));
  useEffect(() => {
    if (panelVisible) {
      activateCatalog('mcpServers');
    }
  }, [panelVisible]);
  const { user } = useAuthContext();
  const {
    availableMCPServers,
    isLoading,
    loadError,
    staleError,
    getServerStatusIconProps,
    getConfigDialogProps,
  } = useMCPServerManager({ observeToolAuthorization: panelVisible });
  useMCPRefresh({ enabled: panelVisible && !isLoading && availableMCPServers.length > 0 });

  const hasCreateAccess = useHasAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permission: Permissions.CREATE,
  });
  const [showDialog, setShowDialog] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const addButtonRef = useRef<HTMLButtonElement | null>(null);
  const configDialogProps = getConfigDialogProps();

  /* The workspace shows a server on a page of its own, named by the URL so Back and a reload
     both land where they should. Beside the sidebar there is no room for a page, so the same
     fields stay in a dialog. */
  const [params, setParams] = useSearchParams();
  const openName = workspace ? params.get('server') : null;
  /** A new server has its own parameter: any string can be a stored server's name. */
  const creating = workspace && hasCreateAccess && params.get('create') === 'server';
  const setOpen = (name: string | null) =>
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('create');
      if (name == null) {
        next.delete('server');
      } else {
        next.set('server', name);
      }
      return next;
    });
  const startCreate = () =>
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('server');
      next.set('create', 'server');
      return next;
    });

  const filteredServers = useMemo(() => {
    if (!searchQuery.trim()) {
      return availableMCPServers;
    }
    const query = searchQuery.toLowerCase();
    return availableMCPServers.filter((server) => {
      const displayName = server.config?.title || server.serverName;
      return (
        displayName.toLowerCase().includes(query) || server.serverName.toLowerCase().includes(query)
      );
    });
  }, [availableMCPServers, searchQuery]);

  if (creating || openName != null) {
    return (
      <>
        <MCPServerPage
          serverName={creating ? null : openName}
          servers={availableMCPServers}
          isLoading={isLoading}
          loadError={loadError}
          onLeave={() => setOpen(null)}
        />
        {configDialogProps && <MCPConfigDialog {...configDialogProps} />}
      </>
    );
  }

  return (
    <div
      role="region"
      aria-labelledby={headingId}
      className={cn('flex h-full w-full flex-col overflow-hidden', !workspace && 'pt-2')}
    >
      {/* Sticky header: title, create, search */}
      <PanelHeader
        title={localize('com_ui_mcp_servers')}
        titleId={headingId}
        admin={user?.role === SystemRoles.ADMIN && <MCPAdminSettings iconOnly />}
        action={
          hasCreateAccess &&
          (workspace ? (
            <TooltipAnchor
              description={localize('com_ui_add_mcp')}
              side="bottom"
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-8 shrink-0"
                  onClick={startCreate}
                  aria-label={localize('com_ui_add_mcp')}
                >
                  <Plus className="size-4" aria-hidden="true" />
                </Button>
              }
            />
          ) : (
            <MCPServerDialog
              open={showDialog}
              onOpenChange={setShowDialog}
              triggerRef={addButtonRef}
            >
              <OGDialogTrigger asChild>
                <TooltipAnchor
                  description={localize('com_ui_add_mcp')}
                  side="bottom"
                  render={
                    <Button
                      ref={addButtonRef}
                      variant="ghost"
                      size="icon"
                      className="size-8 shrink-0"
                      onClick={() => setShowDialog(true)}
                      aria-label={localize('com_ui_add_mcp')}
                    >
                      <Plus className="size-4" aria-hidden="true" />
                    </Button>
                  }
                />
              </OGDialogTrigger>
            </MCPServerDialog>
          ))
        }
        search={
          <FilterInput
            inputId="mcp-filter"
            label={localize('com_ui_filter_mcp_servers')}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            resultCount={isLoading || loadError ? undefined : filteredServers.length}
          />
        }
      />

      {/* Only the list scrolls */}
      <PanelContent
        isLoading={isLoading && !loadError}
        skeleton={<MCPServerCardSkeleton />}
        className="px-3 pb-3"
      >
        {loadError ? (
          <LoadError
            title={localize('com_ui_mcp_servers_load_error')}
            failure={loadError}
            active={panelVisible}
          />
        ) : (
          <MCPServerList
            servers={filteredServers}
            getServerStatusIconProps={getServerStatusIconProps}
            isFiltered={searchQuery.trim().length > 0}
            onOpen={workspace ? setOpen : undefined}
          />
        )}
        {staleError != null && (
          <LoadError
            beside
            title={localize('com_ui_mcp_servers_load_error')}
            failure={staleError}
          />
        )}
      </PanelContent>

      {/* Config Dialog for custom user vars */}
      {configDialogProps && <MCPConfigDialog {...configDialogProps} />}

      {user?.role === SystemRoles.ADMIN && !workspace && (
        <PanelFooter>
          <MCPAdminSettings />
        </PanelFooter>
      )}
    </div>
  );
}
