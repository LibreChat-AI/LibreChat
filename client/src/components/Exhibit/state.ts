import { createContext } from 'react';
import { atom } from 'jotai';
import { activeRunFamily, activeSubagentPanel, sideChatAtom } from '@librechat/chat/react';
import type { LibraryArtifact } from '@librechat/chat/react';

/** Whether the page around has a place for the panel, such as a chat and unlike a share link. */
export const ExhibitSlotContext = createContext(false);

/** The artifact in the panel. One that opened by itself is `quiet`: it does not take the focus. */
export const exhibitAtom = atom<(LibraryArtifact & { quiet?: boolean }) | null>(null);

export const exhibitIdAtom = atom((get) => get(exhibitAtom)?.artifactId ?? null);

/** The last run that opened the panel by itself. It does so once, also if the reader closes it. */
const openedByRun = atom<string | null>(null);

/**
 * Takes in what the reply being written has published. A panel that shows the version before
 * moves on to the new one, and an artifact that is new opens if nothing else is in its place. A
 * reader who looks at an older version, or at something else, is left there.
 */
export const offerExhibitAtom = atom(
  null,
  (get, set, artifact: LibraryArtifact, mayOpen: boolean) => {
    const shown = get(exhibitAtom);
    if (shown?.artifactId === artifact.artifactId) {
      if (shown.version === artifact.version - 1) {
        set(exhibitAtom, { ...artifact, quiet: true });
      }
      return;
    }
    const run = get(activeRunFamily(0));
    const isTaken = shown ?? get(sideChatAtom) ?? get(activeSubagentPanel);
    if (!mayOpen || artifact.version !== 1 || run == null || run === get(openedByRun) || isTaken) {
      return;
    }
    set(openedByRun, run);
    set(exhibitAtom, { ...artifact, quiet: true });
  },
);
