import type { HookCallback } from '@librechat/agents';
import type { CodeExecutionContext } from '~/agents/execution';

/** An unverified execution cannot load any tool, even one that uses no files. */
export class RunFileAccessError extends Error {
  readonly name = 'RunFileAccessError';
}

export class RunFileExpiredError extends Error {
  readonly name = 'RunFileExpiredError';
  constructor() {
    super('This shared-file run has expired. Attach the file to a new turn.');
  }
}

type MemberContext = Pick<CodeExecutionContext, 'environmentType'> | null | undefined;

/** What the model is told, to pass on, about a subagent that a shared-file run cannot use. */
export const UNSHARED_AGENT =
  'This agent works on a connected computer, and agents there cannot get shared files, so it is unavailable while file sharing is on.';
const UNSHARED_TEAM =
  'This team has an agent on a connected computer, and agents there cannot get shared files, so it is unavailable while file sharing is on.';

/** Whether an agent cannot be a subagent of a run that shares files. */
export function isUnsharedMember(context: MemberContext): boolean {
  return context?.environmentType === 'attached';
}

/**
 * The subagents of one shared-file run that cannot be used, by the agent that would call them.
 * `list` says so where they are offered, and `hook` answers a call that is made anyway.
 */
export function createRunFileMembers() {
  const unshared = new Map<string, Map<string, string>>();
  const list = (
    callerId: string,
    config: { type: string; description: string },
    members: readonly MemberContext[],
    team = false,
  ): void => {
    if (!members.some(isUnsharedMember)) return;
    const notice = team ? UNSHARED_TEAM : UNSHARED_AGENT;
    config.description = `${config.description}\n\n${notice}`;
    const refused = unshared.get(callerId) ?? new Map<string, string>();
    unshared.set(callerId, refused.set(config.type, notice));
  };
  const hook: HookCallback<'PreToolUse'> = async ({ agentId, executingAgentId, toolInput }) => {
    const callerId = executingAgentId ?? agentId;
    const type = toolInput.subagent_type;
    const reason =
      callerId != null && typeof type === 'string' ? unshared.get(callerId)?.get(type) : undefined;
    return reason == null ? {} : { decision: 'deny', reason };
  };
  return { list, hook };
}

export type RunFileMembers = ReturnType<typeof createRunFileMembers>;
