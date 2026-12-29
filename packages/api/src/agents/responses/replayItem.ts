import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { InputItem } from './types';

/** Public item identity is meaningful only in this submitted transcript. */
export const submittedResponseItem: unique symbol = Symbol('submittedResponseItem');

/** The stored files that a message of a request names, with their places in its content. A symbol,
 *  so that writing the message as JSON never writes the ids in plain text. */
export const submittedFiles: unique symbol = Symbol('submittedFiles');
export const formattedResponseItems: WeakMap<BaseMessage, string> = new WeakMap();

export function isResponseItemId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512;
}

/** A receipt follows its unique output message before the next user or instruction boundary. */
export function indexSubmittedItems(
  input: InputItem[],
  wanted: Set<string>,
): (itemId: string, receiptId: string) => boolean {
  const positions = new Map<string, { turn: number; index: number; kind: string } | null>();
  let turn = 0;
  for (const [index, item] of input.entries()) {
    if ('role' in item && item.role !== 'assistant') turn++;
    if (!('id' in item) || !item.id || !wanted.has(item.id)) continue;
    const kind = 'role' in item ? item.role : item.type;
    positions.set(item.id, positions.has(item.id) ? null : { turn, index, kind });
  }
  return (itemId: string, receiptId: string): boolean => {
    const item = positions.get(itemId);
    const receipt = positions.get(receiptId);
    return !!(
      item?.kind === 'assistant' &&
      receipt?.kind === 'reasoning' &&
      item.turn === receipt.turn &&
      item.index < receipt.index
    );
  };
}
