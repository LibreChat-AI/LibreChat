import { useMemo } from 'react';
import { normalizeServerName } from 'librechat-data-provider';
import { useCatalogReady } from '../useCatalogWarmup';
import { useMCPServersQuery } from '~/data-provider';

/** These observers mount from rendered messages, so they must not pull the
 * server catalog onto the first-render path ahead of the warmup schedule. */
export function useMCPIconMap(): Map<string, string> {
  const mcpServersReady = useCatalogReady('mcpServers');
  const { data: servers } = useMCPServersQuery({ enabled: mcpServersReady });

  return useMemo(() => {
    const map = new Map<string, string>();
    if (!servers) {
      return map;
    }
    for (const [serverName, config] of Object.entries(servers)) {
      if (config.iconPath) {
        /** Looked up with a server name parsed out of a tool key, which carries the
         *  normalized form, so key the map the same way. */
        map.set(normalizeServerName(serverName), config.iconPath);
      }
    }
    return map;
  }, [servers]);
}

/**
 * Configured MCP server names in the normalized form tool keys are built from,
 * so they can be matched against a key. The config is keyed by the raw name.
 */
export function useMCPServerNames(): string[] {
  const mcpServersReady = useCatalogReady('mcpServers');
  const { data: servers } = useMCPServersQuery({ enabled: mcpServersReady });
  return useMemo(() => (servers ? Object.keys(servers).map(normalizeServerName) : []), [servers]);
}

/**
 * Display names for configured MCP servers (`title` if set, otherwise the configured server key),
 * indexed by both raw key and normalized tool-key form so lookups from either path resolve.
 */
export function useMCPTitleMap(): Map<string, string> {
  const mcpServersReady = useCatalogReady('mcpServers');
  const { data: servers } = useMCPServersQuery({ enabled: mcpServersReady });

  return useMemo(() => {
    const map = new Map<string, string>();
    if (!servers) {
      return map;
    }
    for (const [serverName, config] of Object.entries(servers)) {
      map.set(serverName, config.title?.trim() || serverName);
    }
    for (const [serverName, config] of Object.entries(servers)) {
      const normalized = normalizeServerName(serverName);
      if (!map.has(normalized)) {
        map.set(normalized, config.title?.trim() || serverName);
      }
    }
    return map;
  }, [servers]);
}
