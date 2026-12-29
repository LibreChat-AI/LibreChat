import { createStorageAtom } from '~/store/jotai-utils';

/** Whether the agent editor shows its version history pane beside the form. A preference
 *  of the editor rather than of one agent, so hiding or showing it carries to every agent. */
export const agentHistoryOpenAtom = createStorageAtom<boolean>('agentHistoryOpen', false);
