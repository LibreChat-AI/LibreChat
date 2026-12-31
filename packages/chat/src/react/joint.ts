import { atom } from 'jotai';
import type { PrimitiveAtom } from 'jotai';

/** The request that is one box with the message field, or on its way there or back, and the sheet it
 *  stands on until it is back in its place. */
export type Joined = { call: string; sheet: HTMLElement };

export const joinedAtom: PrimitiveAtom<Joined | null> = atom<Joined | null>(null);

/** The place for a question on top of the message field, inside the one box with it. */
export const dockAtom: PrimitiveAtom<HTMLElement | null> = atom<HTMLElement | null>(null);

/** A composer draws the live questions of its chat, there and in the chat. Without one a question
 *  is drawn by the message it is in. */
export const askHostAtom: PrimitiveAtom<boolean> = atom(false);

/** How many live questions stand in the chat. */
export const standingQuestionsAtom: PrimitiveAtom<number> = atom(0);
