import type { GenericTool, HookCallback } from '@librechat/agents';
import type { Agents } from 'librechat-data-provider';
import type { ResolvedToolApprovalHook } from '../hitl/hooks';

export const SEND_MESSAGE = 'send_message';
export const START_SESSION = 'start_session';
const SESSION_READS: readonly string[] = ['inspect', 'list_events'];
/** Argument the host adds to a question about a locked chat. Its value stands for the agent. */
export const LOCKED_CHAT = 'locked_chat';
// Keep the title and full escaped text within the approval card’s description budget.
const previewLimit = 1_024;

export function fitsApprovalCard(description: string): boolean {
  return (
    description.length <= previewLimit &&
    !/[\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/u.test(description)
  );
}

export type SessionApproval = {
  payload: Agents.ToolApprovalInterruptPayload;
  decisions: readonly Agents.ToolApprovalResolution[];
};

export interface SessionSend {
  agentId: string;
  name?: typeof SEND_MESSAGE | typeof START_SESSION;
  forRun: (approval?: SessionApproval) => {
    tool: GenericTool;
    hook: HookCallback<'PreToolUse'>;
  };
}

export function sessionSendApprovalAsks(
  asks: readonly string[],
  ...tools: Array<SessionSend | undefined>
): readonly string[] {
  return [...asks, ...tools.flatMap((entry) => (entry ? [entry.name ?? SEND_MESSAGE] : []))];
}

export function isSessionReadTool(name: string): boolean {
  return SESSION_READS.includes(name);
}

/** Whether a paused call asks to read one locked chat, which is approved only once. */
export function isLockedChatQuestion({
  name,
  arguments: input,
}: Pick<
  Agents.ToolApprovalInterruptPayload['action_requests'][number],
  'name' | 'arguments'
>): boolean {
  return isSessionReadTool(name) && typeof input === 'object' && LOCKED_CHAT in input;
}

/** What a run that offers the session reads must be admitted with, so a locked chat can ask. */
export function sessionReadAdmission(
  reads: object | undefined,
  approvalCard: boolean,
): { asks: boolean; toolNames: readonly string[]; hooks: ResolvedToolApprovalHook[] } {
  if (reads == null || !approvalCard) return { asks: false, toolNames: [], hooks: [] };
  return {
    asks: true,
    toolNames: SESSION_READS,
    hooks: [{ hook: async () => ({}), matcher: `^(?:${SESSION_READS.join('|')})$` }],
  };
}
