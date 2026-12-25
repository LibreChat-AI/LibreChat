import { atom } from 'jotai';
import type { Stored } from './text';

export interface DraftFile extends Stored {
  text: string;
  /** The text as it was read, to tell whether it changed. */
  original: string;
}

/**
 * The edits to one artifact that are not saved. They stay in memory only, never in the browser's
 * storage, because a computer may be shared.
 */
export interface Draft {
  /** The version the text was read from. */
  from: number;
  /** The newest version when editing began. Saving publishes on top of it, or meets a conflict. */
  base: number;
  files: Record<string, DraftFile>;
}

/**
 * Keyed by account and artifact. Above the frame, so switching between the page and the code loses
 * nothing. Emptied when the session of this tab ends.
 */
export const draftsAtom = atom<Record<string, Draft>>({});
