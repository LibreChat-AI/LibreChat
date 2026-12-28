/**
 * Whether a tool call never ran because a person, a rule or a hook refused it. The run reports such
 * a call as completed, with the refusal in place of a result.
 */
export function isBlockedToolOutput(output: unknown): boolean {
  return typeof output === 'string' && output.startsWith('Blocked: ');
}
