import { useLocalize } from '@librechat/client';
import type { TranslationKeys } from '@librechat/client';
import type { AskAnswerStatus } from '../../react/parts/ask';
import { useAnswerRefusal } from '../../react/parts/inputs';
import { getSubmitFailure } from '../../react/parts/ask';
import { useFinding } from '../errors/finding';

/**
 * What a card says once its submission failed. An answer that content protection refused is named
 * as such, with what was found, since sending the same text again cannot work.
 */
export function useSubmitFailure(
  actionId: string,
  status: AskAnswerStatus,
  error: TranslationKeys,
  refused: TranslationKeys = 'com_ui_tool_input_refused',
): { kind: 'refused' | 'expired' | 'retry'; text: string; call?: string } | undefined {
  const localize = useLocalize();
  const refusal = useAnswerRefusal(actionId);
  const finding = useFinding(
    refusal?.data,
    refusal?.group ? 'com_ui_approval_group_refused' : undefined,
  );
  const key = getSubmitFailure(status, refusal ? refused : error);
  if (!key) return undefined;
  if (status === 'error' && refusal) {
    const text = finding ? `${localize(key)} ${finding}` : localize(key);
    return { kind: 'refused', text, call: refusal.call };
  }
  return { kind: status === 'expired' ? 'expired' : 'retry', text: localize(key) };
}
