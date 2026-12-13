import { useEffect } from 'react';
import { KeyRound } from 'lucide-react';
import { QueryKeys } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import { Alert, Button, InfoHoverCard } from '@librechat/client';
import ServerInitializationSection from '~/components/MCP/ServerInitializationSection';
import { getMCPControlState } from '~/components/MCP/mcpServerUtils';
import MCPConfigDialog from '~/components/MCP/MCPConfigDialog';
import { useLocalize, useMCPServerManager } from '~/hooks';
import { useMCPServersQuery } from '~/data-provider';
import Retry from './Retry';

/**
 * The Connect step for an installed MCP server that needs the user's own credentials: the same
 * sign-in and key controls the MCP settings use. The server is found only by the name the install
 * reports, never by title, so a same-titled server of the user's own is not shown instead.
 * OAuth is required when the listing declares it or the resolved server config says so (a server
 * can need it only after inspection).
 */
export default function Connect({
  serverName,
  oauth,
  credentials,
}: {
  serverName?: string;
  oauth: boolean;
  credentials: boolean;
}) {
  const localize = useLocalize();
  const manager = useMCPServerManager({});
  const { isError, isFetching, refetch } = useMCPServersQuery();
  const { availableMCPServers } = manager;
  const configProps = manager.getConfigDialogProps();
  const queryClient = useQueryClient();
  const server = availableMCPServers.find((item) => item.serverName === serverName);
  const connected =
    server != null &&
    getMCPControlState(
      manager.connectionStatus?.[server.serverName],
      manager.connectionViews?.[server.serverName],
    ) === 'connected';
  /** The install status follows the connection, so `needs_auth` settles without a reload. */
  useEffect(() => {
    if (connected) {
      void queryClient.invalidateQueries([QueryKeys.listingInstall]);
      void queryClient.invalidateQueries([QueryKeys.listing]);
    }
  }, [connected, queryClient]);
  if (server == null && isError) {
    return (
      <Alert variant="error">
        <span>{localize('com_marketplace_error_load')}</span>
        <Retry className="ms-3" working={isFetching} onClick={() => refetch()} />
      </Alert>
    );
  }
  if (server == null) {
    return (
      <p className="text-text-secondary text-sm">{localize('com_marketplace_connect_wait')}</p>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1.5">
        <div className="min-w-0 flex-1">
          <ServerInitializationSection
            serverName={server.serverName}
            requiresOAuth={oauth || server.config.requiresOAuth === true}
            hasCustomUserVars={credentials}
          />
        </div>
        <InfoHoverCard icon="info" text={localize('com_marketplace_connect_hint')} />
      </div>
      {credentials && (
        <Button
          variant="outline"
          onClick={(event) =>
            manager.getServerStatusIconProps(server.serverName)?.onConfigClick(event)
          }
        >
          <KeyRound className="size-4" aria-hidden="true" />
          {localize('com_nav_mcp_configure_server', { 0: server.serverName })}
        </Button>
      )}
      {configProps && <MCPConfigDialog {...configProps} />}
    </div>
  );
}
