import { createStorageAtom } from '~/store/jotai-utils';

/** Whether the prompt editor shows its version history pane beside the form. A preference
 *  of the editor rather than of one prompt, so hiding or showing it carries to every prompt. */
export const promptHistoryOpenAtom = createStorageAtom<boolean>('promptHistoryOpen', true);
