import { createTabIsolatedAtom } from './jotai-utils';

/** Silence threshold in dB. Tabs do not sync it, like the other speech settings. */
export const decibelValueAtom = createTabIsolatedAtom('decibelValue', -45);

/**
 * Whether the microphone turns on again after a spoken message's reply was read aloud. Its key is
 * not the removed `conversationMode`, so a value saved for that switch does not turn this one on.
 */
export const handsFreeAtom = createTabIsolatedAtom('handsFreeConversation', false);
