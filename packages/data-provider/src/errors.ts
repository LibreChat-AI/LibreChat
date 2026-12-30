/** Host-authored markers distinguish delivery from tool execution in stored tool output. */
export const ImageDelivery = {
  failed: 'Error: [image_save_failed] tool call failed: ',
  partial: 'Error: [image_save_partial] tool call failed: ',
  pending:
    'The tool ran. Image delivery is unconfirmed at dispatch. Check the live poll result. Do not retry the tool automatically.',
} as const;

export const SubagentNotice = {
  sdkChanged: 'Subagent error: Subagent configuration changed. Start a new execution.',
  changed:
    'Subagent error: Subagent configuration changed. The settings of this subagent or a team member changed during this answer. Do not call it again in this answer. Ask the user to send a new message after this answer ends.',
  detached:
    'Subagent error: Subagent configuration changed. This subagent or a team member was edited before the task could start. Do not retry in the answer that started this task. A new answer can use the updated settings.',
  skipped:
    'A team was left out after a member was edited. Do not retry that team in the answer that started this task. A new answer will check the team again.',
} as const;

const TOOL_CALL_ERROR_PREFIX = /^Error:\s*(?:\[[^\]]*\]\s*)*tool call failed:\s*/i;

export function hasToolCallErrorPrefix(text: string): boolean {
  return TOOL_CALL_ERROR_PREFIX.test(text);
}

/** Whether a tool output string is one the tool output renderers present as a failure. */
export function isToolErrorOutput(text: string): boolean {
  return hasToolCallErrorPrefix(text) || text.startsWith('Error processing tool');
}

const VALIDATION_FEEDBACK = /^Error:[\s\S]*\n Please fix your mistakes\.$/i;

/**
 * Whether a completed tool call failed. Agents SDK releases serialize tool failures
 * into these host-authored prefixes, and schema-validation feedback into a plain
 * `Error:` block, without carrying `ToolMessage.status` on the wire.
 */
export function isFailedToolOutput(text: string): boolean {
  return (
    hasToolCallErrorPrefix(text) ||
    /^Error processing tool(?::|$)/i.test(text) ||
    VALIDATION_FEEDBACK.test(text)
  );
}

/**
 * Whether a tool call never ran because a person, a rule or a hook refused it. The run reports such
 * a call as completed, with the refusal in place of a result.
 */
export function isBlockedToolOutput(output: unknown): boolean {
  return typeof output === 'string' && output.startsWith('Blocked: ');
}

export function stripToolCallErrorPrefix(text: string): string {
  return text.replace(TOOL_CALL_ERROR_PREFIX, '');
}
