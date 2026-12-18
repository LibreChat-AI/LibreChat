import type { GenericTool, HookCallback } from '@librechat/agents';
import type { Agents } from 'librechat-data-provider';

export const SEND_MESSAGE = 'send_message';
export const START_SESSION = 'start_session';

export interface SessionSend {
  agentId: string;
  name?: typeof SEND_MESSAGE | typeof START_SESSION;
  forRun: (approval?: {
    payload: Agents.ToolApprovalInterruptPayload;
    decisions: readonly Agents.ToolApprovalResolution[];
  }) => {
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
