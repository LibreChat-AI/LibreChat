import { SCHEDULES_PER_CHAT } from 'librechat-data-provider';
import type {
  AgentToolOptions,
  TAutomationLimits,
  TScheduleToolsConfig,
} from 'librechat-data-provider';

export interface AutomationLimits {
  maxPerChat: number;
  minIntervalMinutes: number;
}

/** The operator's limits and the agent's own, where the stricter of two values counts. */
export function resolveScheduleToolLimits(
  operator: TScheduleToolsConfig | undefined,
  agent: TAutomationLimits | undefined,
): AutomationLimits {
  return {
    maxPerChat: Math.min(
      operator?.maxPerChat ?? SCHEDULES_PER_CHAT,
      agent?.maxPerChat ?? Number.POSITIVE_INFINITY,
    ),
    minIntervalMinutes: Math.max(operator?.minIntervalMinutes ?? 1, agent?.minIntervalMinutes ?? 1),
  };
}

/**
 * Defers a capability's tools unless the agent says otherwise, so that one it seldom uses
 * costs it nothing but a line in the tool search. A selection for every tool decides first.
 */
export function deferByDefault(
  options: AgentToolOptions | undefined,
  marker: string,
): AgentToolOptions {
  const own = options?.[marker];
  if (own?.defer_loading != null || options?.['*']?.defer_loading != null) return options ?? {};
  return { ...options, [marker]: { ...own, defer_loading: true } };
}
