import { SUBSCRIBE, UNSUBSCRIBE, FIND_SUBSCRIPTIONS } from 'librechat-data-provider';
import type { LCTool } from '@librechat/agents';

/** Apart from the tools themselves, because lists are made of them while modules load. */
export const SUBSCRIBE_WRITE_TOOL_NAMES: readonly string[] = [SUBSCRIBE, UNSUBSCRIBE];
/** What each tool tells the model it does, which is also how a run knows it from a tool of the same name. */
export const SUBSCRIBE_TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  [FIND_SUBSCRIPTIONS]:
    'What this chat can follow for the person, such as GitHub pull requests and issues, with the kinds of events, what it follows now, and whether you can subscribe here.',
  [SUBSCRIBE]:
    'Follow something outside this chat, such as a pull request or an issue. Its events then arrive here as new turns, so do not check on it yourself. Calling it again for the same item renews or changes it.',
  [UNSUBSCRIBE]: 'Stop following something in this chat.',
};
export const SUBSCRIBE_TOOL_NAMES: ReadonlySet<string> = new Set(
  Object.keys(SUBSCRIBE_TOOL_DESCRIPTIONS),
);

/** Whether a definition is one of these tools, and not another that took its name. */
export function isSubscribeTool(
  definition: Pick<LCTool, 'name' | 'description'> | undefined,
): boolean {
  return (
    definition?.description != null &&
    SUBSCRIBE_TOOL_DESCRIPTIONS[definition.name] === definition.description
  );
}
