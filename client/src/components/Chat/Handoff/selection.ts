import { Constants, handoffId } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';

/** Follow only the selected branch, never siblings or a partial cache. */
export function selectLineage(
  rows: TMessage[] | undefined,
  conversationId: string,
  anchor: string,
) {
  if (!rows) return null;
  const parents = new Map(rows.map((row) => [row.messageId, row]));
  const lineage: string[] = [];
  let id = anchor;
  while (lineage.length < 64) {
    const row = parents.get(id);
    if (row?.conversationId !== conversationId || !handoffId.safeParse(id).success) return null;
    lineage.push(id);
    parents.delete(id);
    if (row.parentMessageId == null || row.parentMessageId === Constants.NO_PARENT) {
      return lineage.reverse();
    }
    id = row.parentMessageId;
  }
  return null;
}
