import { createStorageAtom } from '~/store/jotai-utils';

const DEFAULT_SHOW_LIA = true;

/**
 * Whether Bayan, the welcome screen mascot, is shown. On by default, and only
 * offered when the deployment allows it (`interface.mascot`).
 */
export const showLiaAtom = createStorageAtom<boolean>('showLia', DEFAULT_SHOW_LIA);
