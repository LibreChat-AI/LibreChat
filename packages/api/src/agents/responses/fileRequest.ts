import type { StoredResponseRecord } from '@librechat/data-schemas';
import type { OwnerTextFactory, TextBinding } from '~/protection/private/owner';
import type { ResponsesRunEnvelope } from '../envelope';
import { requireFileText } from '../remote/fileCipher';

type Identity = Pick<
  StoredResponseRecord,
  'userId' | 'tenantId' | 'responseId' | 'conversationId' | 'agentId'
>;
type Payload = ResponsesRunEnvelope['payload'];

function requestBinding(identity: Identity): TextBinding {
  const { userId, tenantId, conversationId, agentId, responseId } = identity;
  const place = [conversationId, agentId, responseId];
  return (version) =>
    version === 'v1'
      ? ['responses-file-request-v1', userId, JSON.stringify(tenantId ?? null), ...place]
      : ['responses-file-request', ...place];
}

/** A protocol input is a string or array. The private object form makes an older worker fail closed. */
export function sealBackgroundFileRequest(
  payload: Payload,
  originalJSON: string,
  identity: Identity,
  getOwnerText?: OwnerTextFactory,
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
  const text = requireFileText(identity.userId, getOwnerText);
  return JSON.stringify({
    ...payload,
    input: { sealedFileInput: text.seal(JSON.stringify(payload.input), requestBinding(identity)) },
  });
}

/** Read after worker authority checks, or inside the trusted recovery owner. Legacy payloads pass through. */
export async function readBackgroundFileRequest(
  record: Identity & { requestJSON: string },
  getOwnerText?: OwnerTextFactory,
): Promise<Payload> {
  const payload = JSON.parse(record.requestJSON);
  if (typeof payload.input === 'string' || Array.isArray(payload.input) || payload.input == null)
    return payload;
  const { sealedFileInput: sealed } = payload.input;
  if (typeof sealed !== 'string') throw new Error('Stored response input is unavailable.');
  const text = await requireFileText(record.userId, getOwnerText).unlock([sealed]);
  return {
    ...payload,
    input: JSON.parse(text.open(sealed, requestBinding(record))),
  };
}
