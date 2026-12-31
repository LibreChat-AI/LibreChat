import { createContext, useContext } from 'react';
import type { Agents, PartMetadata } from 'librechat-data-provider';
import type { Context } from 'react';

export type PauseLabel =
  | 'com_ui_tool_waiting'
  | 'com_ui_tool_input_waiting'
  | 'com_ui_tool_input_waiting_answer'
  | 'com_ui_tool_input_declined';

/** A call can stay open while a reviewer decides, or until a refusal reaches the stream. */
export const ToolPauseContext: Context<string | undefined> = createContext<string | undefined>(
  undefined,
);

export function useToolPause(): string | undefined {
  return useContext(ToolPauseContext);
}

/** The decision reaches the chat before the stream closes the step. The tool cannot run in between. */
export function awaitingRefusal(
  call?: Pick<Agents.ToolCall, 'approval'> &
    Pick<PartMetadata, 'runStepStatus'> & { output?: string | null },
): boolean {
  const decision = call?.approval?.decision;
  return (
    (decision === 'reject' || decision === 'respond') &&
    !call?.output &&
    call?.runStepStatus == null
  );
}
