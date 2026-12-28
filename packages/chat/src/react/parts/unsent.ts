import { atom } from 'jotai';
import type { PrimitiveAtom, useStore } from 'jotai';
import { readAskQuestionsText } from './questionsForm';

/**
 * Text typed into approval cards and not sent yet, by action and then by call and field. The
 * cards hold their own drafts for as long as they show; this copy outlives them, so the composer
 * can be handed the text when the request expires under the reader.
 */
export const approvalTextAtom: PrimitiveAtom<Record<string, Record<string, string>>> = atom<
  Record<string, Record<string, string>>
>({});

/** Takes what was typed into the cards of one expired pause: batch answers and approval notes. */
export function takePauseCardText(store: ReturnType<typeof useStore>, actionId: string): string {
  const { [actionId]: approvals, ...others } = store.get(approvalTextAtom);
  if (approvals != null) {
    store.set(approvalTextAtom, others);
  }
  return [...readAskQuestionsText(store, actionId), ...Object.values(approvals ?? {})]
    .filter((text) => text.trim().length > 0)
    .join('\n\n');
}
