import { dropExpiredArtifacts } from '@librechat/agents';
import { isToolMessage, isAIMessage, isBaseMessage } from '@librechat/agents/langchain/messages';
import type { BaseMessage, ToolMessage } from '@librechat/agents/langchain/messages';
import type { Checkpoint } from '@langchain/langgraph-checkpoint';
import type { KeepArtifactsConfig } from '@librechat/agents';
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

function dropFrom(messages: BaseMessage[], limits?: KeepArtifactsConfig): BaseMessage[] {
  /* The pictures the model keeps seeing are marked. What leaves the request leaves the state. */
  const isOver = (message: BaseMessage): message is ToolMessage =>
    holdsPictures(message) && (limits == null || message.artifact.keep == null);
  const trimmed = limits == null ? messages : dropExpiredArtifacts(messages, limits);
  const answered = messages.reduce(
    (last, message, index) => (isAIMessage(message) ? index : last),
    -1,
  );
  if (!trimmed.some((message, index) => index < answered && isOver(message))) {
    return trimmed;
  }
  return trimmed.map((message, index) =>
    index < answered && isOver(message) ? withoutPictures(message) : message,
  );
}

/**
 * Leaves out of a stored state the pictures that no later request would show. A long run would
 * otherwise grow past what one document can hold and lose its pause. `limits` are those the run
 * sends its requests with. Without them every picture leaves that the model has answered.
 */
export function dropSeenPictures(checkpoint: Checkpoint, limits?: KeepArtifactsConfig): Checkpoint {
  const values = { ...checkpoint.channel_values };
  let changed = false;
  for (const [channel, value] of Object.entries(values)) {
    if (!Array.isArray(value) || value.length === 0 || !value.every(isBaseMessage)) {
      continue;
    }
    const kept = dropFrom(value, limits);
    if (kept !== value) {
      values[channel] = kept;
      changed = true;
    }
  }
  return changed ? { ...checkpoint, channel_values: values } : checkpoint;
}
