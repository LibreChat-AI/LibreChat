import { logger } from '@librechat/data-schemas';
import type { AgentToolKeys } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { MCPLoad } from '../authority/readiness';
import type { ParsedServerConfig } from '~/mcp/types';
import type { ServerKeyReader } from './server';
import { getMissingCustomUserVars } from '~/mcp/utils';
import { bindAgentKey, getServerSlot } from './server';
import { findAgentServerKey } from '~/mcp/auth';
import { getCredentialChoice } from './slots';

type AuthMap = Record<string, Record<string, string>>;

/** What a connection is opened with. The configuration is only there where the agent has a key. */
export interface AgentServerConnection {
  serverConfig?: ParsedServerConfig;
  userMCPAuthMap?: AuthMap;
}

/** One server as an agent uses it while its tools are loaded. */
export interface AgentServer {
  /** The agent's copy where it uses a key of its own, else the configuration as it was found. */
  serverConfig: ParsedServerConfig;
  customUserVars?: Record<string, string>;
  connection: AgentServerConnection;
}

export interface AgentServerLoaderParams {
  agent?: { id?: string; tool_keys?: AgentToolKeys } | null;
  config?: Pick<AppConfig, 'endpoints'> | null;
  /** The values of the person, for all servers of the run. */
  userMCPAuthMap?: AuthMap;
  readServerKey: ServerKeyReader;
  findConfig: (serverName: string) => Promise<ParsedServerConfig | null | undefined>;
  /** Is told why a server's tools are left out. */
  load: Pick<MCPLoad, 'failed' | 'unconfigured' | 'incomplete'>;
  /** Is told of each server whose values are known, also where one of them is missing. */
  onServer?: (server: AgentServer & { serverName: string }) => void;
}

export interface AgentServerLoader {
  /** The server with the values that this agent uses, or nothing where it has no tools for it. */
  find: (serverName: string) => Promise<AgentServer | null>;
  /** The same for a connection that is opened again. `null` where there is none to open. */
  reconnect: (serverName: string) => Promise<AgentServerConnection | null>;
}

/** The configuration to pass on, where a second lookup by name would lose the agent it is bound to. */
export const keepAgentKey = (serverConfig?: ParsedServerConfig | null): AgentServerConnection =>
  serverConfig?.agentKey ? { serverConfig } : {};

/**
 * Finds the servers of one agent while its tools are loaded, with the agent's own values or with
 * those of the person. The key of an agent is read once for each server.
 */
export function createAgentServerLoader({
  agent,
  config,
  userMCPAuthMap,
  readServerKey,
  findConfig,
  load,
  onServer,
}: AgentServerLoaderParams): AgentServerLoader {
  const keys = new Map<string, ReturnType<typeof findAgentServerKey>>();

  function readKey(serverName: string, server: ParsedServerConfig) {
    const known = keys.get(serverName);
    if (known) return known;
    const key = findAgentServerKey({ serverName, server, readServerKey });
    keys.set(serverName, key);
    return key;
  }

  async function resolve(serverName: string): Promise<AgentServer | 'unconfigured' | 'refused'> {
    const found = await findConfig(serverName);
    if (!found) return 'unconfigured';
    const slot = getServerSlot(serverName);
    const serverConfig = bindAgentKey(found, { serverName, agent, config });
    if (!serverConfig.agentKey) {
      const customUserVars = userMCPAuthMap?.[slot];
      return { serverConfig, customUserVars, connection: { userMCPAuthMap } };
    }
    const customUserVars = await readKey(serverName, serverConfig);
    if (!customUserVars) return 'refused';
    const authMap = { ...userMCPAuthMap, [slot]: customUserVars };
    return { serverConfig, customUserVars, connection: { serverConfig, userMCPAuthMap: authMap } };
  }

  async function find(serverName: string): Promise<AgentServer | null> {
    let server: Awaited<ReturnType<typeof resolve>>;
    try {
      server = await resolve(serverName);
    } catch (error) {
      logger.warn(
        '[Tool Definitions] MCP registry unavailable; skipping tool exposure for one server',
      );
      load.failed(serverName, error);
      return null;
    }
    if (server === 'unconfigured') {
      logger.warn(
        '[Tool Definitions] Skipping one MCP server because its configuration is unavailable',
      );
      load.unconfigured(serverName);
      return null;
    }
    if (server === 'refused') {
      load.incomplete(serverName);
      return null;
    }
    onServer?.({ ...server, serverName });
    const missing = getMissingCustomUserVars(server.serverConfig, server.customUserVars);
    if (missing.length > 0) {
      logger.warn('[Tool Definitions] Skipping one MCP server with missing user configuration', {
        missingVariableCount: missing.length,
      });
      load.incomplete(serverName);
      return null;
    }
    return server;
  }

  return {
    find,
    reconnect: async (serverName) => {
      const choice = getCredentialChoice(agent?.tool_keys, getServerSlot(serverName));
      if (choice !== 'agent') return { userMCPAuthMap };
      return (await find(serverName))?.connection ?? null;
    },
  };
}
