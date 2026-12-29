import type { TPlugin } from 'librechat-data-provider';
import type { MCPServerStatusIconProps } from '~/components/MCP/MCPServerStatusIcon';
import type { MCPServerInfo, LocalizeFunction } from '~/common';
import type { ItemStatus } from './types';

/** A tool requires auth when it declares credential fields and isn't authenticated yet. */
export function pluginNeedsAuth(plugin: TPlugin): boolean {
  return (
    Array.isArray(plugin.authConfig) &&
    plugin.authConfig.length > 0 &&
    plugin.authenticated !== true
  );
}

export function getMcpStatus(
  server: Pick<MCPServerInfo, 'isConfigured' | 'isConnected'>,
  props: MCPServerStatusIconProps | null | undefined,
  localize: LocalizeFunction,
): Required<ItemStatus> {
  const { view, serverStatus, isInitializing, canCancel } = props ?? {};
  const state = view?.state ?? serverStatus?.connectionState;
  if (canCancel) {
    return { label: localize('com_ui_mcp_status_waiting'), tone: 'bg-status-warning' };
  }
  if (isInitializing || state === 'connecting') {
    return {
      label: localize('com_ui_connecting'),
      tone: 'bg-status-info motion-safe:animate-pulse',
    };
  }
  if (state === 'failed' || state === 'error') {
    return { label: localize('com_ui_mcp_status_failed'), tone: 'bg-status-error' };
  }
  if (state === 'needs_authorization' && (view?.observation ?? serverStatus)?.signInEnded) {
    return { label: localize('com_ui_mcp_status_expired'), tone: 'bg-status-warning' };
  }
  if (state === 'on_demand' && view?.canUse) {
    return { label: localize('com_ui_mcp_status_on_demand'), tone: 'bg-status-info' };
  }
  if (view?.canUse ?? (state === 'connected' || (state == null && server.isConnected))) {
    return { label: localize('com_nav_mcp_status_connected'), tone: 'bg-status-success' };
  }
  if (state === 'needs_configuration' || state === 'needs_authorization' || !server.isConfigured) {
    return { label: localize('com_ui_tools_needs_setup'), tone: 'bg-status-warning' };
  }
  return { label: localize('com_ui_mcp_status_not_connected'), tone: 'bg-status-neutral' };
}
