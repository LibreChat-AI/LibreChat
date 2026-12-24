import { ErrorTypes } from 'librechat-data-provider';

export const NOTHING_TO_SEND_MESSAGE =
  'There is nothing to send to the model. Add a user message with content, or shorten the input if it does not fit in the context window of the model.';

/** How the SDK words its own refusal of a run whose messages are all dropped. */
const SDK_PREFIX = `{"type":"${ErrorTypes.EMPTY_MESSAGES}"`;

interface TurnMessage {
  role: string;
  content?: unknown;
  tool_calls?: unknown;
}

/**
 * Whether no message of a request would reach the model: instructions alone, or messages
 * without content. An empty string is content, and goes to the model as it always has.
 */
export function hasNothingToSend(messages: readonly TurnMessage[]): boolean {
  return messages.every(({ role, content, tool_calls }) => {
    if (role === 'system' || role === 'developer') return true;
    if (Array.isArray(tool_calls) && tool_calls.length > 0) return false;
    return content == null || (Array.isArray(content) && content.length === 0);
  });
}

/** A request that runs a skill by hand brings a message of its own. */
export function invokesSkill({ manualSkills }: { manualSkills?: unknown }): boolean {
  return Array.isArray(manualSkills) && manualSkills.length > 0;
}

export function isNothingToSendError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith(SDK_PREFIX);
}
