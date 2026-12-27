type OwnedAttachment = {
  file_id?: unknown;
  filepath?: unknown;
  toolCallId?: unknown;
  agentId?: unknown;
  stepId?: unknown;
};

/**
 * What makes two attachments of one response the same entry. Each tool card shows the
 * attachments of its own call, so a file is told apart by its owners too. An entry that stands
 * for no file, such as the notice of one that could not be saved, is only the same as an exact
 * copy: its name alone says nothing about which call it belongs to.
 */
export function storedAttachmentKey(attachment: unknown): string {
  const { file_id, filepath, toolCallId, agentId, stepId } = (attachment ?? {}) as OwnedAttachment;
  const file = file_id ?? filepath;
  if (file == null) {
    return JSON.stringify(attachment);
  }
  return JSON.stringify([file, toolCallId, agentId, stepId]);
}
