import type { StoredResponseRecord } from '@librechat/data-schemas';
import type { OwnerTextFactory, Seal, TextBinding } from '~/protection/private/owner';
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
  /** Nothing for a request without files, which is stored as it is. */
  seal: Seal | undefined,
): string {
  if (!seal) return originalJSON;
  return JSON.stringify({
    ...payload,
    input: { sealedFileInput: seal(JSON.stringify(payload.input), requestBinding(identity)) },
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
