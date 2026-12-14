import type { TInterfaceConfig } from 'librechat-data-provider';

/**
 * Whether the deployment runs schedules at all, as `getLimits` decides: absent, null and
 * `false` are off, `true` is on, and the object form is on unless it sets `use: false`. An
 * entry offered where this is false leads to a create or run the backend rejects.
 */
export function schedulesEnabled(config: Partial<TInterfaceConfig>['schedules']): boolean {
  return (
    config != null && config !== false && !(typeof config === 'object' && config.use === false)
  );
}

export function fixedSchedulesEnabled(config: Partial<TInterfaceConfig>['schedules']): boolean {
  return (
    config != null && typeof config === 'object' && config.use !== false && config.fixed === true
  );
}
