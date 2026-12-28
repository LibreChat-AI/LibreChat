import {
  SCHEDULES_PER_CHAT,
  automationLimitsSchema,
  scheduleToolsConfigSchema,
  subscribeToolsConfigSchema,
} from 'librechat-data-provider';
import type { AgentToolOptions } from 'librechat-data-provider';
import { deferByDefault, resolveScheduleToolLimits } from './settings';

describe('resolveScheduleToolLimits', () => {
  it('falls back to the default count and no other limit', () => {
    expect(resolveScheduleToolLimits(undefined, undefined)).toEqual({
      maxPerChat: SCHEDULES_PER_CHAT,
      minIntervalMinutes: 1,
    });
  });

  it('takes the stricter of both, whichever side it is on', () => {
    const loose = { maxPerChat: 9, minIntervalMinutes: 5, maxDays: 90 };
    const strict = { maxPerChat: 2, minIntervalMinutes: 60, maxDays: 7 };
    expect(resolveScheduleToolLimits(loose, strict)).toEqual(strict);
    expect(resolveScheduleToolLimits(strict, loose)).toEqual(strict);
  });

  it('lets no agent go past the default count that an operator left alone', () => {
    expect(resolveScheduleToolLimits({}, { maxPerChat: 50 }).maxPerChat).toBe(SCHEDULES_PER_CHAT);
  });

  it('lets a server look further ahead for schedules than it lets a subscription last', () => {
    expect(scheduleToolsConfigSchema.parse({ maxDays: 365 })).toEqual({ maxDays: 365 });
    expect(subscribeToolsConfigSchema.safeParse({ maxDays: 365 }).success).toBe(false);
  });

  it.each([{ maxPerChat: 0 }, { maxPerChat: 1.5 }, { minIntervalMinutes: 0 }, { maxDays: 0 }])(
    'accepts no %j',
    (limits) => {
      expect(automationLimitsSchema.safeParse(limits).success).toBe(false);
    },
  );
});

describe('deferByDefault', () => {
  it('defers, and keeps what else the agent chose', () => {
    const limits = { maxPerChat: 2 };
    expect(deferByDefault(undefined, 'schedule')).toEqual({ schedule: { defer_loading: true } });
    expect(deferByDefault({ schedule: { limits } }, 'schedule')).toEqual({
      schedule: { limits, defer_loading: true },
    });
  });

  it.each<AgentToolOptions>([
    { schedule: { defer_loading: false } },
    { '*': { defer_loading: false } },
  ])('leaves the choice %j alone', (options) => {
    expect(deferByDefault(options, 'schedule')).toEqual(options);
  });
});
