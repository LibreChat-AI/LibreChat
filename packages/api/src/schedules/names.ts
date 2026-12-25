import { CREATE_SCHEDULE, LIST_SCHEDULES, CANCEL_SCHEDULE } from 'librechat-data-provider';
import type { LCTool } from '@librechat/agents';

/** Apart from the tools themselves, because lists are made of them while modules load. */
export const SCHEDULE_WRITE_TOOL_NAMES: readonly string[] = [CREATE_SCHEDULE, CANCEL_SCHEDULE];
/** What each tool tells the model it does, which is also how a run knows it from a tool of the same name. */
export const SCHEDULE_TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  [CREATE_SCHEDULE]:
    'Schedule yourself to run later for the person: once ("check this again in two hours") or repeatedly. They can change or remove it in Automations.',
  [LIST_SCHEDULES]:
    "List the person's schedules that run you, with ids and results, and whether you can create one here.",
  [CANCEL_SCHEDULE]: 'Remove a schedule that you created.',
};
export const SCHEDULE_TOOL_NAMES: ReadonlySet<string> = new Set(
  Object.keys(SCHEDULE_TOOL_DESCRIPTIONS),
);

/** Whether a definition is one of these tools, and not another that took its name. */
export function isScheduleTool(
  definition: Pick<LCTool, 'name' | 'description'> | undefined,
): boolean {
  return (
    definition?.description != null &&
    SCHEDULE_TOOL_DESCRIPTIONS[definition.name] === definition.description
  );
}
