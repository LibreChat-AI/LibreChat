import { AgentCapabilities, defaultAgentCapabilities } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';

/** Whether agents on this server may have keys of their own. */
export function allowsToolKeys(config?: Pick<AppConfig, 'endpoints'> | null): boolean {
  const capabilities = config?.endpoints?.agents?.capabilities ?? defaultAgentCapabilities;
  return capabilities.includes(AgentCapabilities.tool_keys);
}
