import type { AppConfig } from '@librechat/data-schemas';

/** Whether the deployment takes events at all, which it does only where it says so. */
export function areEventsConfigured(config: Pick<AppConfig, 'endpoints'> | undefined): boolean {
  return config?.endpoints?.agents?.events?.enabled === true;
}
