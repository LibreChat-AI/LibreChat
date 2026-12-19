import type { StoredResponseRecord } from '@librechat/data-schemas';
import type { ResponseFileCipherFactory } from '../remote/fileCipher';
import type { ResponsesRunEnvelope } from '../envelope';
import { requireResponseFileCipher } from '../remote/fileCipher';

type Identity = Pick<
  StoredResponseRecord,
  'userId' | 'tenantId' | 'responseId' | 'conversationId' | 'agentId'
>;
type Payload = ResponsesRunEnvelope['payload'];

function requestBinding(identity: Identity) {
  return [
    'responses-file-request-v1',
    identity.userId,
    JSON.stringify(identity.tenantId ?? null),
    identity.conversationId,
    identity.agentId,
    identity.responseId,
  ];
}

/** A protocol input is a string or array. The private object form makes an older worker fail closed. */
export function sealBackgroundFileRequest(
  payload: Payload,
  originalJSON: string,
  identity: Identity,
  getFileCipher?: ResponseFileCipherFactory,
): string {
  if (
    !Array.isArray(payload.input) ||
    !payload.input.some((item) => {
      const parts =
        item.type === 'function_call_output' ? item.output : Reflect.get(item, 'content');
      return (
        Array.isArray(parts) &&
        parts.some(
          (part) =>
            part?.type === 'input_file' ||
            (part?.type === 'input_image' && typeof part.file_id === 'string'),
        )
      );
    })
  )
    return originalJSON;
  const codec = requireResponseFileCipher(getFileCipher);
  return JSON.stringify({
    ...payload,
    input: { sealedFileInput: codec.seal(JSON.stringify(payload.input), requestBinding(identity)) },
  });
}

/** Read after worker authority checks, or inside the trusted recovery owner. Legacy payloads pass through. */
export function readBackgroundFileRequest(
  record: Identity & { requestJSON: string },
  getFileCipher?: ResponseFileCipherFactory,
): Payload {
  const payload = JSON.parse(record.requestJSON);
  if (typeof payload.input === 'string' || Array.isArray(payload.input) || payload.input == null)
    return payload;
  if (typeof payload.input.sealedFileInput !== 'string')
    throw new Error('Stored response input is unavailable.');
  const codec = requireResponseFileCipher(getFileCipher);
  return {
    ...payload,
    input: JSON.parse(codec.open(payload.input.sealedFileInput, requestBinding(record))),
  };
}
