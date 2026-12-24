import { useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import { KeyRound } from 'lucide-react';
import { QueryKeys } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import { Alert, Button, InfoHoverCard } from '@librechat/client';
import type { TListingInstall } from 'librechat-data-provider';
import ServerInitializationSection from '~/components/MCP/ServerInitializationSection';
import { getMCPControlState } from '~/components/MCP/mcpServerUtils';
import MCPConfigDialog from '~/components/MCP/MCPConfigDialog';
import { useMCPTitleMap } from '~/hooks/MCP/useMCPIconMap';
import { useLocalize, useMCPServerManager } from '~/hooks';
import { useMCPServersQuery } from '~/data-provider';
import Retry from './Retry';

/**
 * The Connect step for an installed MCP server that needs the user's own credentials: the same
 * sign-in and key controls the MCP settings use. The server is found only by the name the install
 * reports, never by title, so a same-titled server of the user's own is not shown instead.
 * The live server can still be on an older version after an activation failure.
 */
function Server({ serverName, onConnected }: { serverName?: string; onConnected?: () => void }) {
  const localize = useLocalize();
  const manager = useMCPServerManager({});
  const { isError, isFetching, refetch } = useMCPServersQuery();
  const { availableMCPServers } = manager;
  const configProps = manager.getConfigDialogProps();
  const queryClient = useQueryClient();
  const titles = useMCPTitleMap();
  const server = availableMCPServers.find((item) => item.serverName === serverName);
  const state =
    server &&
    getMCPControlState(
      manager.connectionStatus?.[server.serverName],
      manager.connectionViews?.[server.serverName],
    );
  const connected = state === 'connected';
  const before = useRef(state);
  /** Not for a server that was connected already: its controls are what the user came for. */
  useEffect(() => {
    if (connected && before.current && before.current !== 'connected') {
      onConnected?.();
    }
    before.current = state;
  }, [state, connected, onConnected]);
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
  const controls = manager.getServerStatusIconProps(server.serverName);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1.5">
        <div className="min-w-0 flex-1">
          <ServerInitializationSection
            serverName={server.serverName}
            requiresOAuth={
              server.config.oauth != null ||
              server.config.requiresOAuth === true ||
              controls?.serverStatus?.requiresOAuth === true
            }
            hasCustomUserVars={controls?.hasCustomUserVars}
          />
        </div>
        <InfoHoverCard icon="info" text={localize('com_marketplace_connect_hint')} />
      </div>
      {controls?.hasCustomUserVars && (
        <Button variant="outline" onClick={controls.onConfigClick}>
          <KeyRound className="size-4" aria-hidden="true" />
          {localize('com_nav_mcp_configure_server', {
            0: titles.get(server.serverName) ?? server.serverName,
          })}
        </Button>
      )}
      {configProps && <MCPConfigDialog {...configProps} />}
    </div>
  );
}

export default function Connect({
  serverName,
  agentSetup,
  onConnected,
}: Pick<TListingInstall, 'serverName' | 'agentSetup'> & {
  /** The user has just connected the server of `serverName` here. */
  onConnected?: () => void;
}) {
  const localize = useLocalize();
  if (!agentSetup) {
    return serverName ? (
      <Server serverName={serverName} onConnected={onConnected} />
    ) : (
      <Alert variant="warning">{localize('com_marketplace_needs_auth')}</Alert>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <Link
        to={`/workspace/agents?agent=${encodeURIComponent(agentSetup.agentId)}`}
        className="text-text-primary w-fit text-sm underline"
      >
        {localize('com_marketplace_agent_settings')}
      </Link>
      {agentSetup.servers.map((name) => (
        <Server key={name} serverName={name} />
      ))}
    </div>
  );
}
