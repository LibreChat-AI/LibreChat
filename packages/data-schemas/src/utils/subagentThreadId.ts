/**
 * Subagent thread conversations take RFC 9562 v8 UUIDs with a fixed `b` variant nibble, a
 * namespace the API refuses for any conversation a person starts, so the id alone tells a
 * thread from a conversation.
 */
export const SUBAGENT_THREAD_ID_PATTERN: RegExp =
  /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-b[0-9a-f]{3}-[0-9a-f]{12}$/i;
