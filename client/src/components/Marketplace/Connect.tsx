import { useRef, useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { QueryKeys } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Spinner, ErrorCard, InfoHoverCard } from '@librechat/client';
import type { TListingInstall } from 'librechat-data-provider';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { getMCPControlState } from '~/components/MCP/mcpServerUtils';
import MCPConfigDialog from '~/components/MCP/MCPConfigDialog';
import { useMCPTitleMap } from '~/hooks/MCP/useMCPIconMap';
import { useLocalize, useMCPServerManager } from '~/hooks';
import { useMCPServersQuery } from '~/data-provider';

/**
 * The Connect step for an installed MCP server that needs the user's own credentials: the same
 * dialog the MCP settings use. The server is found only by the name the install
 * reports, never by title, so a same-titled server of the user's own is not shown instead.
 * The live server can still be on an older version after an activation failure.
 */
function Server({ serverName, onConnected }: { serverName?: string; onConnected?: () => void }) {
  const localize = useLocalize();
  const manager = useMCPServerManager({});
  const serversQuery = useMCPServersQuery();
  const failure = useQueryFailure(serversQuery, serverName);
  const { availableMCPServers } = manager;
  const [open, setOpen] = useState(false);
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
  if (server == null && failure != null) {
    return (
      <ErrorCard
        message={localize('com_ui_mcp_servers_load_error')}
        manualRetryFailed={failure.manualRetryFailed}
        action={retryAction(failure, localize('com_ui_retry'))}
      />
    );
  }
  if (server == null) {
    return (
      <p className="text-text-secondary text-sm">{localize('com_marketplace_connect_wait')}</p>
    );
  }
  const name = server.serverName;
  const hasFields = Object.keys(server.config.customUserVars ?? {}).length > 0;
  const requestScoped =
    manager.connectionViews?.[name]?.requestScoped ?? server.requestScoped === true;
  const working = manager.isInitializing(name) && manager.getOAuthUrl(name) == null;
  const configures = connected || (hasFields && requestScoped);
  return (
    <div className="flex items-center gap-1.5">
      <Button
        type="button"
        variant={configures ? 'outline' : 'submit'}
        disabled={working}
        onClick={() => {
          setOpen(true);
          /** Nothing to fill in first, so the press already connects. */
          if (!configures && !hasFields) void manager.connectServer(name);
        }}
      >
        {working && <Spinner className="size-4" />}
        {localize(configures ? 'com_nav_mcp_configure_server' : 'com_nav_mcp_connect_server', {
          0: titles.get(name) ?? name,
        })}
      </Button>
      <InfoHoverCard icon="info" text={localize('com_marketplace_connect_hint')} />
      <MCPConfigDialog serverName={name} isOpen={open} onOpenChange={setOpen} />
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
