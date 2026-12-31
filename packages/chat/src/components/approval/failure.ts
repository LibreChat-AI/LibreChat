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
): string | undefined {
  const localize = useLocalize();
  const finding = useFinding(useAnswerRefusal(actionId));
  const key = getSubmitFailure(status, finding ? refused : error);
  if (!key) return undefined;
  return finding && status === 'error' ? `${localize(key)} ${finding}` : localize(key);
}
