import { createStorageAtom } from './jotai-utils';

const DEFAULT_AUTO_SCROLL = true;

/**
 * Whether opening a conversation lands the reader on its newest message.
 * Persisted under the same `autoScroll` key the Recoil atom used, so a stored
 * preference survives the migration.
 */
export const autoScrollAtom = createStorageAtom<boolean>('autoScroll', DEFAULT_AUTO_SCROLL);

/** Whether the chat keeps scrolling to the newest text while a response is written. */
export const followResponseAtom = createStorageAtom<boolean>('followResponse', true);
