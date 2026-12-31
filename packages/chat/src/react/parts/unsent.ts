import { atom } from 'jotai';
import type { PrimitiveAtom, useStore } from 'jotai';
import { askQuestionsFormFamily } from './questionsForm';

/**
 * Text typed into approval cards and not sent yet, by action and then by call and field. This
 * outlives the cards so the composer can recover the text when a request expires.
 */
export const approvalTextAtom: PrimitiveAtom<Record<string, Record<string, string>>> = atom<
  Record<string, Record<string, string>>
>({});

type CardText = { questions: Record<string, string>; notes: Record<string, string> };

// A field map is replaced on edit. Rebinding the same map after navigation is not an edit.
const bound = new WeakSet<object>();

/** Restore only words, never a choice or a decision. A tab with edits keeps its own copy. */
export function bindPauseCardText(
  store: ReturnType<typeof useStore>,
  actionId: string,
  initial: CardText | undefined,
  save: (text: CardText, before: CardText) => void,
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
  const empty = {};
  const read = () => ({
    questions: store.get(form).text,
    notes: store.get(approvalTextAtom)[actionId] ?? empty,
  });
  // An edit made while saving was off has never been bound to storage.
  const baseline = (fields: Record<string, string>, restored?: Record<string, string>) =>
    fields === restored || bound.has(fields) || !Object.keys(fields).length ? fields : empty;
  const local = read();
  let current = {
    questions: baseline(local.questions, initial?.questions),
    notes: baseline(local.notes, initial?.notes),
  };
  const changed = () => {
    const next = read();
    bound.add(next.questions).add(next.notes);
    if (current.questions === next.questions && current.notes === next.notes) return;
    const before = current;
    current = next;
    save(next, before);
  };
  changed();
  const stopQuestions = store.sub(form, changed);
  const stopNotes = store.sub(approvalTextAtom, changed);
  return () => {
    stopQuestions();
    stopNotes();
  };
}

/**
 * Words that were typed while an answer was on its way and are not part of it, by conversation. The
 * answer is over once it arrives, so the message field gives them back beside its own draft.
 */
export const lateTextAtom: PrimitiveAtom<Record<string, string>> = atom<Record<string, string>>({});

/**
 * The stop that the message field answers now. Its answer can be sent from a card as well, by Retry
 * or by the last decision, and the field has to be emptied the same way then: `begin` is called as
 * the answer leaves, and what it returns once it has arrived.
 */
export const fieldAnswerAtom: PrimitiveAtom<{
  actionId: string;
  begin: () => () => void;
} | null> = atom<{ actionId: string; begin: () => () => void } | null>(null);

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
