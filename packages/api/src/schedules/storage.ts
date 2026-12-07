import type { AppConfig } from '@librechat/data-schemas';

export function createFixedScheduleStorageGate(): {
  configure: (config: AppConfig) => void;
  enabled: () => boolean;
} {
  let enabled = false;
  return {
    configure({ interfaceConfig }) {
      const config = interfaceConfig?.schedules;
      // Disabling dispatch does not retire holds owned by work already admitted.
      enabled ||= typeof config === 'object' && config?.fixedDispatch === true;
    },
    enabled: () => enabled,
  };
}
