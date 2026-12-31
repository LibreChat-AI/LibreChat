import { isToolMessage, isAIMessage, isBaseMessage } from '@librechat/agents/langchain/messages';
import type { BaseMessage, ToolMessage } from '@librechat/agents/langchain/messages';
import type { Checkpoint } from '@langchain/langgraph-checkpoint';
import { MODEL_ONLY_ARTIFACT_KEY } from '~/agents/tools';

const holdsPictures = (message: BaseMessage): message is ToolMessage =>
  isToolMessage(message) &&
  message.artifact?.[MODEL_ONLY_ARTIFACT_KEY] === true &&
  message.artifact.content?.length > 0;

/** The same message without its pictures. The one of the running graph stays as it is. */
function withoutPictures(message: ToolMessage): ToolMessage {
  return Object.create(Object.getPrototypeOf(message), {
    ...Object.getOwnPropertyDescriptors(message),
    artifact: {
      value: { ...message.artifact, content: [] },
      configurable: true,
      enumerable: true,
      writable: true,
    },
  });
}

function dropFrom(messages: BaseMessage[]): BaseMessage[] {
  const answered = messages.reduce(
    (last, message, index) => (isAIMessage(message) ? index : last),
    -1,
  );
  if (!messages.some((message, index) => index < answered && holdsPictures(message))) {
    return messages;
  }
  return messages.map((message, index) =>
    index < answered && holdsPictures(message) ? withoutPictures(message) : message,
  );
}

/**
 * Leaves out of a stored state the pictures that the model has answered since. It gets a picture
 * only in the step after the read, so a run could not use them again, but a long one would grow
 * past what one document can hold and lose its pause.
 */
export function dropSeenPictures(checkpoint: Checkpoint): Checkpoint {
  const values = { ...checkpoint.channel_values };
  let changed = false;
  for (const [channel, value] of Object.entries(values)) {
    if (!Array.isArray(value) || value.length === 0 || !value.every(isBaseMessage)) {
      continue;
    }
    const kept = dropFrom(value);
    if (kept !== value) {
      values[channel] = kept;
      changed = true;
    }
  }
  return changed ? { ...checkpoint, channel_values: values } : checkpoint;
}
