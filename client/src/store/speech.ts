import { createTabIsolatedAtom } from './jotai-utils';

/** Silence threshold in dB. Tabs do not sync it, like the other speech settings. */
export const decibelValueAtom = createTabIsolatedAtom('decibelValue', -45);
