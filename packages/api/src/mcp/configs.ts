import type { AppConfig } from '@librechat/data-schemas';
import type { MCPServerLookupOptions, ParsedServerConfig } from './types';
import type { MCPServersRegistry } from './registry/MCPServersRegistry';

type Config = Pick<AppConfig, 'interfaceConfig' | 'mcpConfig'>;
type User = Pick<MCPServerLookupOptions, 'idOnTheSource'> & { role?: string };

interface ConfigDeps {
  registry: {
    ensureConfigServers: (
      config: NonNullable<Config['mcpConfig']>,
    ) => Promise<Record<string, ParsedServerConfig>>;
    getAllServerConfigs: MCPServersRegistry['getAllServerConfigs'];
  };
  load: () => Promise<Config | undefined>;
  logger: Pick<Console, 'warn'>;
}

/** Reuse the same scoped config for registry resolution and response policy. */
export async function resolveMCPConfigSnapshot(
  userId: string,
  user: User | undefined,
  { registry, load, logger }: ConfigDeps,
): Promise<{ servers: Record<string, ParsedServerConfig>; config?: Config }> {
  const config = await load();
  let tier: Record<string, ParsedServerConfig> = {};
  try {
    tier = await registry.ensureConfigServers(config?.mcpConfig ?? {});
  } catch {
    logger.warn('[resolveAllMcpConfigs] Config server resolution failed; continuing without');
  }
  const servers = await registry.getAllServerConfigs(userId, tier, user?.role || undefined, {
    idOnTheSource: user?.idOnTheSource,
  });
  return { servers, config };
}
