import { useRef, useMemo, useCallback, useLayoutEffect } from 'react';
import type {
  MCPServersListResponse,
  MCPServerStatus,
  MCPServersResponse,
} from 'librechat-data-provider';
import type { MCPServerInfo } from '~/common';
import { getMCPConnectKey } from './connection';

type Catalog = Map<string, { key: string; revision?: number; tools?: MCPServerInfo['tools'] }>;

/** A failed passive discovery also comes back as a successful empty catalog.
 * Allow manual choices from remembered rows while offline in this editor.
 * Automatic selection and server-side authorization still use live data. */
export default function useKnownTools(
  servers: Map<string, MCPServerInfo>,
  configs: MCPServersListResponse | undefined,
  status: Record<string, MCPServerStatus> | undefined,
  owner: string,
  data?: MCPServersResponse,
  revision?: number,
  cached = false,
) {
  const previous = useRef<Catalog>(new Map());
  const rows = useMemo(() => {
    const next: Catalog = new Map();
    for (const [name, server] of servers) {
      const config = configs?.[name];
      const state = status?.[name];
      if (!config || !server.isConfigured) continue;
      const blocked =
        data?.servers[name]?.authorizationState === 'reauth_required' ||
        state?.signInEnded === true ||
        state?.authorizationState === 'needs_authorization' ||
        state?.authorizationState === 'error' ||
        state?.configurationState === 'needs_configuration';
      const key = JSON.stringify([
        config.updatedAt,
        getMCPConnectKey(config, owner),
        !!server.requestScoped,
        !!config.consumeOnly,
        blocked,
      ]);
      const last = previous.current.get(name);
      // A warm catalog can predate the definitions even on first mount. Compare
      // query generations locally, never the browser clock with the server clock.
      if (
        cached ||
        (last &&
          revision != null &&
          last.revision === revision &&
          (last.key !== key || !last.tools))
      ) {
        next.set(name, { key, revision });
        continue;
      }
      const remember =
        !blocked && !server.requestScoped && !config.consumeOnly && !server.isConnected;
      const tools = remember && !server.tools.length && last?.key === key ? last.tools : undefined;
      next.set(name, { key, revision, tools: tools ?? server.tools });
    }
    return next;
  }, [servers, configs, status, owner, data, revision, cached]);
  useLayoutEffect(() => {
    previous.current = rows;
  }, [rows]);
  return useCallback(
    (name: string) => {
      const row = rows.get(name);
      // A changed definition invalidates even the live query's previous response.
      if (!row || row.tools?.length === 0) return undefined;
      return row.tools ?? null;
    },
    [rows],
  );
}
