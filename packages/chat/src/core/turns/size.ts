import { createPayload, removeNullishValues } from 'librechat-data-provider';
import type { TSubmission } from 'librechat-data-provider';
import { withGenerationProtocolBody } from '../protocol';

/** The Express JSON parser's existing 3 MiB limit. */
const MAX_BODY_BYTES = 3 * 1024 * 1024;

/** Only called when a turn would consume an unfinished upload as inline text. */
export function exceedsInlinePasteLimit(submission: TSubmission): boolean {
  const { payload } = createPayload(submission);
  const json = JSON.stringify(withGenerationProtocolBody(removeNullishValues(payload)));
  return json.length > MAX_BODY_BYTES || new TextEncoder().encode(json).length > MAX_BODY_BYTES;
}
