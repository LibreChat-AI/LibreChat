import type { HostPrograms, FailedServers } from '~/agents/host/recovery';
import type { LCAvailableTools, MCPServers } from './types';
import { reportProgramNeeds } from './programs/needs';

/** The part of the MCP manager that knows the servers everyone shares. */
export interface AppServers {
  getAppToolFunctions(): Promise<LCAvailableTools | null>;
  connectAppServers(): Promise<void>;
}

export interface AppToolsPublication {
  servers: MCPServers;
  manager: AppServers;
  registry: () => FailedServers;
  /** Puts the tools where every process finds them. */
  merge: (tools: LCAvailableTools) => Promise<unknown>;
  programs?: HostPrograms;
}

/**
 * Makes the tools of the servers that everyone shares known, and opens the lasting connections to
 * them. Programs that did not run yet follow in the background.
 */
export async function publishAppTools({
  servers,
  manager,
  registry,
  merge,
  programs,
}: AppToolsPublication): Promise<LCAvailableTools> {
  reportProgramNeeds(servers, programs?.place);
  const publish = async (): Promise<LCAvailableTools> => {
    const tools = (await manager.getAppToolFunctions()) ?? {};
    try {
      await merge(tools);
    } finally {
      await manager.connectAppServers();
    }
    return tools;
  };
  const tools = await publish();
  void programs?.recover({ servers, registry: registry(), publish });
  return tools;
}
