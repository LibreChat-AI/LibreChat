import { SCHEDULES_PER_CHAT } from 'librechat-data-provider';
import type {
  AgentToolOptions,
  TAutomationLimits,
  TScheduleToolsConfig,
  TSubscribeToolsConfig,
} from 'librechat-data-provider';

export interface AutomationLimits {
  maxPerChat: number;
  minIntervalMinutes: number;
  /** How many days ahead a run may be. */
  maxDays?: number;
}

/** The smaller of two limits, where one left out does not limit. */
export function stricter(a: number | undefined, b: number | undefined): number | undefined {
  if (a == null) return b;
  return b == null ? a : Math.min(a, b);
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
    maxDays: stricter(operator?.maxDays, agent?.maxDays),
  };
}

/** What limits following from a chat. Where a value is unset, the limits of events alone count. */
export interface SubscribeLimits {
  maxPerChat?: number;
  maxDays?: number;
  maxPerHour?: number;
}

/** The operator's limits and the agent's own, where the stricter of two values counts. */
export function resolveSubscribeToolLimits(
  operator: TSubscribeToolsConfig | undefined,
  agent: TAutomationLimits | undefined,
): SubscribeLimits {
  return {
    maxPerChat: stricter(operator?.maxPerChat, agent?.maxPerChat),
    maxDays: stricter(operator?.maxDays, agent?.maxDays),
    maxPerHour: stricter(operator?.maxPerHour, agent?.maxPerHour),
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
