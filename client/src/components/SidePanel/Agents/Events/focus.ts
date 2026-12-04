import { atom } from 'jotai';

/** A request to show one of an agent's event subscriptions in the agent builder. */
export type EventsFocus = { agentId: string; subscription: string };

/**
 * Set by a turn an event started, to open the subscription it ran under; the builder selects
 * the agent, and its Automations section brings the subscription into view and clears the request.
 */
export const eventsFocusAtom = atom<EventsFocus | null>(null);
