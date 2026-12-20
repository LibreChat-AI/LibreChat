import { EmptyState, SectionIcons } from '@librechat/client';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import type { MCPServerStatusIconProps } from '~/components/MCP/MCPServerStatusIcon';
import type { MCPServerDefinition } from '~/hooks';
import { useWorkspace } from '~/components/Workspace/presentation';
import { NoMatches, VirtualGrid } from '~/components/ui';
import { TileGrid } from '~/components/Workspace/Tile';
import { useLocalize, useHasAccess } from '~/hooks';
import MCPServerCard from './MCPServerCard';

interface MCPServerListProps {
  servers: MCPServerDefinition[];
  getServerStatusIconProps: (serverName: string) => MCPServerStatusIconProps;
  isFiltered?: boolean;
  onClearFilter?: () => void;
  /** Opens a server's own page; given only in the full-page workspace. */
  onOpen?: (serverName: string) => void;
}

/**
 * Renders a list of MCP server cards with empty state handling
 */
export default function MCPServerList({
  servers,
  getServerStatusIconProps,
  isFiltered = false,
  onClearFilter,
  onOpen,
}: MCPServerListProps) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const canCreateEditMCPs = useHasAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permission: Permissions.CREATE,
  });

  if (servers.length === 0) {
    if (isFiltered) {
      return (
        <NoMatches
          icon={SectionIcons.mcp}
          message={localize('com_ui_no_mcp_servers_match')}
          onClear={onClearFilter}
        />
      );
    }
    return (
      <EmptyState
        icon={SectionIcons.mcp}
        title={localize('com_ui_no_mcp_servers')}
        description={localize('com_ui_add_first_mcp_server')}
      />
    );
  }

  const cards = servers.map((server) => (
    <MCPServerCard
      key={`card_${server.serverName}`}
      server={server}
      getServerStatusIconProps={getServerStatusIconProps}
      canCreateEditMCPs={canCreateEditMCPs}
      onOpen={onOpen}
    />
  ));

  if (workspace && onOpen) {
    return <TileGrid label={localize('com_ui_mcp_servers')}>{cards}</TileGrid>;
  }

  return (
    <VirtualGrid label={localize('com_ui_mcp_servers')} gap={2} estimateSize={64}>
      {cards}
    </VirtualGrid>
  );
}
