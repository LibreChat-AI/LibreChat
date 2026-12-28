import { ContentTypes } from 'librechat-data-provider';
import type { StoredContentPart } from 'librechat-data-provider';
import { getPartKeyIndex, isEmptyContentPart } from '../content';
import { partAgentId, partToolCallId } from './owners';

/**
 * A key for each part of a reply, by the index the part streamed at. It holds while the reply
 * streams, settles and is read again, when empty parts are gone and places have shifted: a tool
 * call by its agent, its id and which call of that id it is, any other part by which of its type
 * it is for its agent, and an empty one by its place.
 */
export function partKeys(
  content: ReadonlyArray<StoredContentPart | undefined> | undefined,
  indexAt: (position: number) => number = (position) => position,
): Map<number, string> {
  const keys = new Map<number, string>();
  const counts = new Map<string, number>();
  content?.forEach((part, position) => {
    if (part == null) {
      return;
    }
    const index = getPartKeyIndex(part, indexAt(position));
    const call = part.type === ContentTypes.TOOL_CALL;
    if (!call && isEmptyContentPart(part)) {
      keys.set(index, JSON.stringify([index]));
      return;
    }
    const owner = [partAgentId(part) ?? '', call ? partToolCallId(part) : part.type];
    const name = JSON.stringify(owner);
    const nth = counts.get(name) ?? 0;
    counts.set(name, nth + 1);
    keys.set(index, JSON.stringify([...owner, nth]));
  });
  return keys;
}
