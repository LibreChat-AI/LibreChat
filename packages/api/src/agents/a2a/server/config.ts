import type { A2AServingConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';

/** The settings while A2A is on. A task is a background response, so it needs both switches. */
export function getServingConfig(
  config: Pick<AppConfig, 'endpoints'>,
): A2AServingConfig | undefined {
  const remote = config.endpoints?.agents?.remoteApi;
  if (!remote?.a2a?.enabled || !remote.background?.enabled) return undefined;
  return remote.a2a;
}
