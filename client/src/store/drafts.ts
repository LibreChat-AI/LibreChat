import { atom } from 'jotai';
import { areaDraftsAtom } from '@librechat/chat/react';
import { dropUnsentAtom } from '~/components/Exhibit/unsent';

/**
 * Drops what was typed or drawn and not sent: artifact text and markup, and the marks and text of
 * an image edit. All of it is for the person who made it, so every way a session ends runs this.
 */
export const resetDraftsAtom = atom(null, (_get, set) => {
  set(dropUnsentAtom);
  set(areaDraftsAtom, {});
});
