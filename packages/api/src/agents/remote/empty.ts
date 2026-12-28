import { callerMay, ErrorTypes } from 'librechat-data-provider';

export const NOTHING_TO_SEND_MESSAGE =
  'There is nothing to send to the model. Add a user message with content. If the request is long, it may not fit in the context window of the model.';

/** How the SDK words its own refusal of a run whose messages are all dropped. */
const SDK_PREFIX = `{"type":"${ErrorTypes.EMPTY_MESSAGES}"`;

/** The same refusal when the agent's own instructions or tools fill the window, which its owner
 *  has to change and no request can. */
const AGENT_TOO_LARGE = /exceed(?:ing)? maxContextTokens/;

type CallerAgent = Parameters<typeof callerMay>[0];

interface TurnMessage {
  role: string;
  content?: unknown;
  tool_calls?: unknown;
}

/** Content that joins the instructions of an agent. Anything else stays a message of the run. */
function isText(content: unknown): boolean {
  return (
    typeof content === 'string' ||
    (Array.isArray(content) && content.every((part) => part?.type === 'text'))
  );
}

/**
 * Whether no message of a request would reach the model: messages without content, or text that
 * only instructs an agent. An agent that takes no instructions of a caller reads their system
 * messages as the person's, so without one that does, those count as messages. An empty string
 * is content, and goes to the model as it always has.
 */
export function hasNothingToSend(messages: readonly TurnMessage[], agent?: CallerAgent): boolean {
  const instructs = agent != null && callerMay(agent, 'instructions');
  return messages.every(({ role, content, tool_calls }) => {
    if (Array.isArray(tool_calls) && tool_calls.length > 0) return false;
    if (content == null || (Array.isArray(content) && content.length === 0)) return true;
    return instructs && (role === 'system' || role === 'developer') && isText(content);
  });
}

/** A skill run by hand adds a message beside those sent, so such a request is left to the run. */
export function invokesSkill({ manualSkills }: { manualSkills?: unknown }): boolean {
  return Array.isArray(manualSkills) && manualSkills.length > 0;
}

export function isNothingToSendError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.startsWith(SDK_PREFIX) &&
    !AGENT_TOO_LARGE.test(error.message)
  );
}
