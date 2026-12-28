import type { ChatCompletionRunEnvelope, ResponsesRunEnvelope } from '../envelope';

type Envelope =
  | Pick<ChatCompletionRunEnvelope, 'protocol' | 'payload'>
  | Pick<ResponsesRunEnvelope, 'protocol' | 'payload'>;

/** The parts of the messages of a request. A file in a tool result was read by the caller's own
 *  tool and is not one that the person sent. */
function readParts(envelope: Envelope): object[] {
  const items =
    envelope.protocol === 'responses' ? envelope.payload.input : envelope.payload.messages;
  if (!Array.isArray(items)) return [];
  return items.flatMap((item: object) => {
    const content = 'content' in item ? item.content : undefined;
    return Array.isArray(content) ? content.filter((part) => part && typeof part === 'object') : [];
  });
}

/**
 * The ids of stored files that the messages of a request name, for the tools of the run. The parts
 * are validated later, when their content is read for the model. A request that names more files
 * than `limit` is refused there, so none of them is looked up before.
 */
export function readNamedFileIds(envelope: Envelope, limit = 0): string[] {
  const ids = readParts(envelope).flatMap((part) => {
    const source = 'file' in part && part.file ? part.file : part;
    const id = typeof source === 'object' && 'file_id' in source ? source.file_id : undefined;
    return typeof id === 'string' && id ? [id] : [];
  });
  return limit > 0 && ids.length > limit ? [] : [...new Set(ids)];
}
