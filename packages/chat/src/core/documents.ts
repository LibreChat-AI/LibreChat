/** A stored message's `model` may be a document id rather than a model name. */
const DOCUMENT_ID_PREFIXES = ['agent_', 'asst_'];

/** A document id: a storage key, never a name to show. */
export const isDocumentId = (value: string): boolean =>
  DOCUMENT_ID_PREFIXES.some((prefix) => value.startsWith(prefix));
