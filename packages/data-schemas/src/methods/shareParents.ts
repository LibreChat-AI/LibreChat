export type SharedParent = { messageId: string; parentMessageId: string };

/** A share retains its public edges when a private playground turn is inserted. */
export function applySharedParents<
  T extends { messageId: string; parentMessageId?: string | null },
>(rows: T[], parents?: readonly SharedParent[]): T[] {
  if (!parents?.length) return rows;
  const byId = new Map(
    parents.map(({ messageId, parentMessageId }) => [messageId, parentMessageId]),
  );
  return rows.map((row) => {
    const parentMessageId = byId.get(row.messageId);
    return parentMessageId === undefined ? row : { ...row, parentMessageId };
  });
}

/**
 * Messages whose parent was deleted after sharing move up to the nearest one that is left.
 * `parents` still has the edges of the deleted ones.
 */
export function closeSharedGaps<T extends { messageId: string; parentMessageId?: string | null }>(
  rows: T[],
  parents: readonly SharedParent[] = [],
): T[] {
  const kept = new Set(rows.map((row) => row.messageId));
  const byId = new Map(parents.map((edge) => [edge.messageId, edge.parentMessageId]));
  return rows.map((row) => {
    let parentMessageId = row.parentMessageId;
    const seen = new Set<string>();
    while (parentMessageId && !kept.has(parentMessageId) && !seen.has(parentMessageId)) {
      seen.add(parentMessageId);
      parentMessageId = byId.get(parentMessageId) ?? parentMessageId;
    }
    return parentMessageId === row.parentMessageId ? row : { ...row, parentMessageId };
  });
}

/** Preserve the edge from the first private insertion until an explicit republication. */
export function retainSharedParents(
  existing: readonly SharedParent[],
  messages: readonly { messageId: string; parentMessageId: string }[],
): SharedParent[] {
  const retained = new Map(existing.map((edge) => [edge.messageId, edge]));
  for (const edge of messages) {
    if (!retained.has(edge.messageId)) retained.set(edge.messageId, edge);
  }
  return [...retained.values()];
}
