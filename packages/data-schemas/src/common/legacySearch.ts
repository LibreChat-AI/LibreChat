import { Constants, decideDestinationWrite } from 'librechat-data-provider';

const blockedReplies: readonly string[] = [
  String(Constants.ASSISTANT_OUTPUT_BLOCKED_FINISH_REASON),
  String(Constants.ASSISTANT_OUTPUT_FAILED_FINISH_REASON),
];

export function legacySearchWithheldFilter(): {
  $or: [{ privacyRevision: { $ne: null } }, { finish_reason: { $in: typeof blockedReplies } }];
} {
  return { $or: [{ privacyRevision: { $ne: null } }, { finish_reason: { $in: blockedReplies } }] };
}

export function allowsLegacyProjection(row: {
  finish_reason?: unknown;
  privacyRevision?: unknown;
}): boolean {
  const prefix = blockedReplies.some((reason) => reason === row.finish_reason);
  if (!prefix && row.privacyRevision == null) return true;
  // Legacy search cannot supply evidence for a protected message or display-only prefix.
  return decideDestinationWrite({
    destination: 'search_index',
    scope: 'owner',
    source: prefix ? 'assistant_reply' : 'user_message',
    payload: prefix ? 'approved_prefix' : 'canonical_text',
    binding: { tenantId: '', scopeId: '', writeId: '' },
  }).ok;
}
