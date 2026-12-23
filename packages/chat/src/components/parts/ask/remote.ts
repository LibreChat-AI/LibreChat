import { A2AQuestions } from 'librechat-data-provider';
import type { TranslationKeys } from '@librechat/client';
import type { Agents } from 'librechat-data-provider';

interface Words {
  header: TranslationKeys;
  options?: Partial<Record<string, TranslationKeys>>;
}

let table: ReadonlyMap<string, Words> | undefined;

/** Built on first use, as the ids are not there yet while this module loads. */
function getWords(id: string): Words | undefined {
  table ??= new Map<string, Words>([
    [A2AQuestions.DETAILS, { header: 'com_ui_a2a_details' }],
    [
      A2AQuestions.APPROVAL,
      {
        header: 'com_ui_a2a_approval',
        options: { approve: 'com_ui_approve', reject: 'com_ui_reject' },
      },
    ],
    [
      A2AQuestions.SIGN_IN,
      {
        header: 'com_ui_a2a_sign_in',
        options: { done: 'com_ui_a2a_sign_in_done', cancel: 'com_ui_cancel' },
      },
    ],
  ]);
  return table.get(id);
}

/** Puts our own words on the card of a remote agent. Any other question stays as it is. */
export function localizeQuestion(
  question: Agents.AskUserQuestionBatchItem,
  localize: (key: TranslationKeys) => string,
): Agents.AskUserQuestionBatchItem {
  const words = getWords(question.id);
  if (!words) return question;
  return {
    ...question,
    header: localize(words.header),
    options: question.options?.map((option) => {
      const key = words.options?.[option.value];
      return key ? { ...option, label: localize(key) } : option;
    }),
  };
}
