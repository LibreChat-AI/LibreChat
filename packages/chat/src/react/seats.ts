import { createContext } from 'react';
import { atom } from 'jotai';
import type { PrimitiveAtom } from 'jotai';
import type { Context } from 'react';

/**
 * The place inside each waiting call where its request can stand, by the id of the call. A call
 * whose group is closed again keeps its entry without a place, so it is still known to be in the
 * chat. One that was never drawn has no entry.
 */
export const seatsAtom: PrimitiveAtom<ReadonlyMap<string, HTMLElement | null>> = atom<
  ReadonlyMap<string, HTMLElement | null>
>(new Map<string, HTMLElement | null>());

/** The entry of a question whose call is not drawn. Its place is in the message then. */
export const askSpot = (id: string): string => `question:${id}`;

/** The calls whose request was moved from the message field into the call. A new request is not
 *  among them, so it always arrives at the field. */
export const seatedCallsAtom: PrimitiveAtom<readonly string[]> = atom<readonly string[]>([]);

/** The calls whose reader folded the request away inside them, with the arrow of the call's row. */
export const foldedSeatsAtom: PrimitiveAtom<readonly string[]> = atom<readonly string[]>([]);

/** The paused actions whose requests a composer draws, at the field or in their calls. The chat
 *  draws no card of its own for them. */
export const heldActionsAtom: PrimitiveAtom<readonly string[]> = atom<readonly string[]>([]);

/** The questions that are drawn live, in the chat or on the message field, by paused action. */
export const shownAsksAtom: PrimitiveAtom<readonly string[]> = atom<readonly string[]>([]);

/** What the row of a call opens and closes while its request stands in it: the request, in place of
 *  the call's own details, which would say the same again. */
export type Seat = { open: boolean; toggle: () => void };

export const SeatContext: Context<Seat | null> = createContext<Seat | null>(null);
