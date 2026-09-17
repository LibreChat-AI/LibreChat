import { Check } from 'lucide-react';
import * as Ariakit from '@ariakit/react';
import { MCPIcon, CustomIcon, TooltipAnchor } from '@librechat/client';
import type { MCPServerDefinition } from '~/hooks/MCP/useMCPServerManager';
import type { MCPServerStatusIconProps } from './MCPServerStatusIcon';
import {
  getStatusColor,
  getMCPStatusLabelKey,
  shouldShowActionButton,
  type ConnectionStatusMap,
} from './mcpServerUtils';
import MCPServerStatusIcon from './MCPServerStatusIcon';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

interface MCPServerMenuItemProps {
  server: MCPServerDefinition;
  isSelected: boolean;
  connectionStatus?: ConnectionStatusMap;
  isInitializing?: (serverName: string) => boolean;
  statusIconProps?: MCPServerStatusIconProps | null;
  onToggle: (serverName: string) => void;
}

export default function MCPServerMenuItem({
  server,
  isSelected,
  connectionStatus,
  isInitializing,
  statusIconProps,
  onToggle,
}: MCPServerMenuItemProps) {
  const localize = useLocalize();
  const displayName = server.config?.title || server.serverName;
  const statusColor = getStatusColor(
    server.serverName,
    connectionStatus,
    isInitializing,
    statusIconProps?.view,
  );
  const statusLabelKey = getMCPStatusLabelKey(
    connectionStatus?.[server.serverName],
    isInitializing?.(server.serverName),
    statusIconProps?.view,
  );
  const accessibleLabel = statusLabelKey
    ? `${displayName}, ${localize(statusLabelKey, { 0: server.serverName })}`
    : displayName;
  const showActionButton = shouldShowActionButton(statusIconProps);

  return (
    <Ariakit.MenuItemCheckbox
      hideOnClick={false}
      name="mcp-servers"
      value={server.serverName}
      checked={isSelected}
      onChange={() => onToggle(server.serverName)}
      aria-label={accessibleLabel}
      className={cn(
        'group flex w-full cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2',
        'outline-hidden transition-all duration-150',
        'hover:bg-surface-hover data-[active-item]:bg-surface-hover',
        isSelected && 'bg-surface-active-alt',
      )}
    >
      {/* Server Icon with Status Dot */}
      <div className="text-text-primary relative shrink-0">
        {server.config?.iconPath ? (
          <CustomIcon
            src={server.config.iconPath}
            className="h-8 w-8 rounded-lg object-cover"
            alt=""
          />
        ) : (
          <div className="bg-surface-tertiary text-text-secondary flex h-8 w-8 items-center justify-center rounded-lg">
            <MCPIcon className="h-5 w-5" />
          </div>
        )}
        {/* Status dot - decorative, status is announced via aria-label on MenuItem */}
        <div
          aria-hidden="true"
          className={cn(
            'border-surface-secondary absolute -inset-e-0.5 -bottom-0.5 h-3 w-3 rounded-full border-2',
            statusColor,
          )}
        />
      </div>

      {/* Server Info */}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="text-text-primary truncate text-sm font-medium">{displayName}</span>
        </div>
        {server.config?.description && (
          <TooltipAnchor
            description={server.config.description}
            side="bottom"
            role="note"
            className="text-text-secondary cursor-pointer text-xs max-sm:line-clamp-2 sm:truncate"
            render={<p>{server.config.description}</p>}
          />
        )}
      </div>

      {/* Action Button - only show when actionable */}
      {showActionButton && statusIconProps && (
        <div className="shrink-0" onClick={(e) => e.stopPropagation()}>
          <MCPServerStatusIcon {...statusIconProps} />
        </div>
      )}

      {/* Selection Indicator - purely visual, state conveyed by aria-checked on MenuItem */}
      <span
        aria-hidden="true"
        className={cn(
          'flex h-4 w-4 shrink-0 items-center justify-center rounded-sm border',
          isSelected
            ? 'border-border-xheavy bg-surface-inverted text-text-inverted'
            : 'border-border-xheavy bg-transparent',
        )}
      >
        {isSelected && <Check className="h-4 w-4" />}
      </span>
    </Ariakit.MenuItemCheckbox>
  );
}
