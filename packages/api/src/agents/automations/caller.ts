import type { AutomationCaller, AutomationCallerDeps } from './toolkit';
import type { RunAutomationDependencies } from '../host/automation';
import type { SubscribeToolDeps } from '../events/subscribe';
import type { ScheduleToolDeps } from '~/schedules/tools';
import { createSubscribeCaller } from '../events/subscribe';
import { createScheduleCaller } from '~/schedules/tools';

interface CallerDeps extends Omit<AutomationCallerDeps<never>, 'getDeps'> {
  schedules: () => ScheduleToolDeps;
  subscriptions: () => SubscribeToolDeps;
}

/** Executes in the web process what a run that was handed over calls of these tools. */
export function createAutomationCaller({
  schedules,
  subscriptions,
  ...deps
}: CallerDeps): RunAutomationDependencies['automate'] {
  const callers: AutomationCaller[] = [
    createScheduleCaller({ ...deps, getDeps: schedules }),
    createSubscribeCaller({ ...deps, getDeps: subscriptions }),
  ];
  return async (user, call) => {
    for (const execute of callers) {
      const reply = await execute(user, call);
      if (reply) return reply;
    }
    throw new Error('A run called an automation tool that does not exist');
  };
}
