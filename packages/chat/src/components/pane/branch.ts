import type { TMessage } from 'librechat-data-provider';
import type { useStore } from 'jotai';
import { siblingIdxFamily, siblingKey } from '../../react/thread';
import { ROOT_KEY, buildThreadIndex } from '../../core/thread';

type Store = ReturnType<typeof useStore>;

/** The message shown of those that answer one parent. */
export type Branch = { parentId: string; messageId: string };

/** What answers `parentId` in a chat, oldest first, and where the one shown is kept. A first message
 *  has no parent in the list, so the choice between several is kept under the chat's own id. */
function siblings(messages: TMessage[], parentId: string, chatId: string) {
  const { children } = buildThreadIndex(messages);
  const nested = messages.some(({ messageId }) => messageId === parentId);
  return {
    ids: children.get(nested ? parentId : ROOT_KEY) ?? [],
    shown: siblingIdxFamily(nested ? parentId : siblingKey(chatId)),
  };
}

export function readBranch(
  store: Store,
  messages: TMessage[],
  parentId: string,
  chatId: string,
): Branch | undefined {
  const { ids, shown } = siblings(messages, parentId, chatId);
  const messageId = ids[ids.length - store.get(shown) - 1];
  return messageId === undefined ? undefined : { parentId, messageId };
}

/** Shows a branch again. `false` while the list does not hold it. */
export function showBranch(
  store: Store,
  messages: TMessage[],
  { parentId, messageId }: Branch,
  chatId: string,
): boolean {
  const { ids, shown } = siblings(messages, parentId, chatId);
  const at = ids.indexOf(messageId);
  if (at < 0) {
    return false;
  }
  store.set(shown, ids.length - at - 1);
  return true;
}
