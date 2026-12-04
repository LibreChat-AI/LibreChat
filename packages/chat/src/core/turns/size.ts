import { createPayload, isAssistantsEndpoint, removeNullishValues } from 'librechat-data-provider';
import type { TSubmission } from 'librechat-data-provider';
import { withGenerationProtocolBody } from '../protocol';

/** The Express JSON parser's existing 3 MiB limit. */
const MAX_BODY_BYTES = 3 * 1024 * 1024;

/** Only called when a turn would consume an unfinished upload as inline text. */
export function exceedsInlinePasteLimit(submission: TSubmission): boolean {
  const { payload } = createPayload(submission);
  const body = removeNullishValues(payload);
  const conversation = submission.conversation;
  const legacy = isAssistantsEndpoint(conversation?.endpointType ?? conversation?.endpoint);
  const json = JSON.stringify(legacy ? body : withGenerationProtocolBody(body));
  return json.length > MAX_BODY_BYTES || new TextEncoder().encode(json).length > MAX_BODY_BYTES;
}
