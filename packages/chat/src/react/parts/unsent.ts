import { atom } from 'jotai';
import type { PrimitiveAtom, useStore } from 'jotai';
import { askQuestionsFormFamily } from './questionsForm';

/**
 * Text typed into approval cards and not sent yet, by action and then by call and field. The
 * cards hold their own drafts for as long as they show; this copy outlives them, so the composer
 * can be handed the text when the request expires under the reader.
 */
export const approvalTextAtom: PrimitiveAtom<Record<string, Record<string, string>>> = atom<
  Record<string, Record<string, string>>
>({});

type CardText = { questions: Record<string, string>; notes: Record<string, string> };

/** Restore only words, never a choice or a decision. A tab with edits keeps its own copy. */
export function bindPauseCardText(
  store: ReturnType<typeof useStore>,
  actionId: string,
  initial: CardText | undefined,
  save: (text: CardText) => void,
): () => void {
  const form = askQuestionsFormFamily(actionId);
  if (initial) {
    if (Object.keys(store.get(form).text).length === 0 && Object.keys(initial.questions).length) {
      store.set(form, (state) => ({ ...state, text: initial.questions }));
    }
    if (!store.get(approvalTextAtom)[actionId] && Object.keys(initial.notes).length) {
      store.set(approvalTextAtom, (all) => ({ ...all, [actionId]: initial.notes }));
    }
  }
  let questions = store.get(form).text;
  let notes = store.get(approvalTextAtom)[actionId];
  // Saving may have been switched on after the first edit.
  if (
    (questions !== initial?.questions && Object.values(questions).some(Boolean)) ||
    (notes && notes !== initial?.notes && Object.values(notes).some(Boolean))
  ) {
    save({ questions, notes: notes ?? {} });
  }
  const changed = () => {
    const next = store.get(form).text;
    const fields = store.get(approvalTextAtom)[actionId];
    if (questions === next && notes === fields) return;
    questions = next;
    notes = fields;
    save({ questions, notes: notes ?? {} });
  };
  const stopQuestions = store.sub(form, changed);
  const stopNotes = store.sub(approvalTextAtom, changed);
  return () => {
    stopQuestions();
    stopNotes();
  };
}

/** Takes what was typed into the cards of one expired pause: batch answers and approval notes. */
export function takePauseCardText(store: ReturnType<typeof useStore>, actionId: string): string {
  const { [actionId]: approvals, ...others } = store.get(approvalTextAtom);
  if (approvals != null) {
    store.set(approvalTextAtom, others);
  }
  const form = askQuestionsFormFamily(actionId);
  const answers = Object.values(store.get(form).text);
  if (answers.length) store.set(form, (state) => ({ ...state, text: {} }));
  return [...answers, ...Object.values(approvals ?? {})]
    .filter((text) => text.trim().length > 0)
    .join('\n\n');
}
