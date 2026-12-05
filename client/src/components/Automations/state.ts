import { atom } from 'jotai';

/**
 * Optional agent filter applied to the Automations panel list, such as when opening
 * Automations from an agent's Manage link in Agent Builder.
 */
export const automationsAgentFilterAtom = atom<string | null>(null);
