import { ContentTypes, parseCommandOutput, stripAgentIdSuffix } from 'librechat-data-provider';
import type { StoredContentPart } from 'librechat-data-provider';

const MARK = '[own secrets needed: ';

export interface Needed {
  agentId: string;
  names: string[];
}

/** The secrets that commands of a reply had to do without, by the agent that ran them. */
export function findNeeded(
  content: ReadonlyArray<StoredContentPart | undefined> | undefined,
  agentId: string,
): Needed[] {
  const found = new Map<string, Set<string>>();
  const visit = (
    parts: ReadonlyArray<StoredContentPart | undefined> | undefined,
    owner: string,
  ) => {
    for (const part of parts ?? []) {
      if (part?.type !== ContentTypes.TOOL_CALL) continue;
      const call = part[ContentTypes.TOOL_CALL];
      if (call == null || !('name' in call)) continue;
      /** An agent that answers beside another one has a number after its saved id. */
      const runner = stripAgentIdSuffix(part.agentId ?? owner);
      if ('subagent_content' in call && Array.isArray(call.subagent_content)) {
        visit(call.subagent_content, call.subagentIdentity?.subagentAgentId ?? runner);
      }
      const { output } = call;
      if ('executor' in call && call.executor === 'attached_workspace' && output?.includes(MARK)) {
        const names = found.get(runner) ?? new Set();
        for (const name of parseCommandOutput(output)?.ownSecrets ?? []) names.add(name);
        if (names.size > 0) found.set(runner, names);
      }
    }
  };
  visit(content, agentId);
  return [...found].map(([id, names]) => ({ agentId: id, names: [...names] }));
}
