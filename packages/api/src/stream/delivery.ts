/**
 * Whether a tool's attachment can be sent now: always to a run's stream, and to a response only
 * once it has started. Otherwise the caller gets the attachment back to send with its answer.
 */
export function canSendAttachment({
  streamId,
  res,
}: {
  streamId?: string | null;
  res?: { headersSent?: boolean } | null;
}): boolean {
  return Boolean(streamId) || res?.headersSent === true;
}
