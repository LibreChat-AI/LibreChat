import { atom } from 'jotai';
import type { ConnectionProvider } from 'librechat-data-provider';

/**
 * Optional agent filter applied to the Automations panel list, such as when opening
 * Automations from an agent's Manage link in Agent Builder.
 */
export const automationsAgentFilterAtom = atom<string | null>(null);

export type AutomationsPanelTarget =
  | { kind: 'schedule'; id: string; agentId?: string }
  | { kind: 'event'; id: string; provider?: ConnectionProvider; agentId?: string };

/**
 * Pending editor target requested from outside the Automations panel (for example,
 * Agent Builder's Add menu or a chat turn's View subscription link).
 * Consumed and cleared by AutomationsPanel.
 */
export const automationsTargetAtom = atom<AutomationsPanelTarget | null>(null);

/** Browser Back restores the original list entry, without the editor's navigation state. */
export const lastListSearchAtom = atom<{ key: string; search: string } | null>(null);
