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
