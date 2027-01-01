import type { AppConfig } from '@librechat/data-schemas';

/** Whether the deployment runs schedules at all, which it does only where it says so. */
export function areSchedulesConfigured(
  config: Pick<AppConfig, 'interfaceConfig'> | undefined,
): boolean {
  const schedules = config?.interfaceConfig?.schedules;
  if (schedules == null || schedules === false) return false;
  return schedules === true || schedules.use !== false;
}

/** Whether a schedule's runs are held to what its owner allowed. Elsewhere there is nothing to choose. */
export function hasScheduleConsent(
  config: Pick<AppConfig, 'interfaceConfig'> | undefined,
): boolean {
  const schedules = config?.interfaceConfig?.schedules;
  return typeof schedules === 'object' && schedules?.mcpConsent?.enabled === true;
}
