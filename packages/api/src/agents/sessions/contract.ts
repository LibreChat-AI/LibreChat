import type { GenericTool, HookCallback } from '@librechat/agents';
import type { Agents } from 'librechat-data-provider';

export const SEND_MESSAGE = 'send_message';

export interface SessionSend {
  agentId: string;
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
  send?: SessionSend,
): readonly string[] {
  return send == null ? asks : [...asks, SEND_MESSAGE];
}
