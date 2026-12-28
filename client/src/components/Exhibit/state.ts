import { createContext } from 'react';
import { atom } from 'jotai';
import {
  parseDraft,
  sideChatAtom,
  activeRunFamily,
  activeSubagentPanel,
  sideChatRequestAtom,
} from '@librechat/chat/react';
import type {
  ExhibitPanel,
  SavedArtifacts,
  ArtifactWriting,
  LibraryArtifact,
} from '@librechat/chat/react';
import type { Getter } from 'jotai';
import { draftsAtom, isUnsavedIn } from './edit/store';

/** Whether the page around has a place for the panel, such as a chat and unlike a share link. */
export const ExhibitSlotContext = createContext(false);

/** What opens artifacts in a shared chat, where they show in a window and not in the panel. */
export const ReaderPanelContext = createContext<ExhibitPanel | null>(null);

export interface Exhibit extends LibraryArtifact {
  /** Opened by itself: it does not take the focus, and it makes way for the next that does. */
  quiet?: boolean;
  /** The arguments that it was previewed from. The preview stays until this version is there. */
  drawn?: string;
  /**
   * Whether the reader chose this version when there was a newer one, and so stays there. Not known
   * of one that was opened from its row.
   */
  held?: boolean;
}

/** The artifact in the panel. */
export const exhibitAtom = atom<Exhibit | null>(null);

/**
 * The call whose new artifact is previewed while it is written, in place of what the panel held.
 * Its arguments change many times a second, so they are an atom apart.
 */
export const draftAtom = atom<string | null>(null);
export const draftArgsAtom = atom('');
/** What the last preview was drawn from, for the artifact that takes its place. */
const lastDraftAtom = atom('');

/** The artifacts that calls at work are changing, by the id of the call. */
const changesAtom = atom<Readonly<Record<string, string>>>({});
export const changingAtom = atom((get) => new Set(Object.values(get(changesAtom))));

/**
 * What calls have saved before they answered, so that it can be opened also if they never do. By
 * the id of the reply, as some providers repeat the ids of calls.
 */
export const savedAtom = atom<Readonly<Record<string, SavedArtifacts>>>({});

/** What the reader asks for takes the place of a preview, and closing the panel ends both. */
export const openExhibitAtom = atom(null, (_get, set, artifact: LibraryArtifact | null) => {
  set(draftAtom, null);
  set(exhibitAtom, artifact);
});

/** Another version, which the reader has chosen. The artifact is theirs from then on. */
export const showExhibitVersionAtom = atom(null, (get, set, version: number, held: boolean) => {
  const shown = get(exhibitAtom);
  if (shown) {
    set(exhibitAtom, { ...shown, version, held, quiet: false, drawn: undefined });
  }
});

/** The last run that opened the panel by itself. It does so once, also if the reader closes it. */
const openedByRun = atom<string | null>(null);

/**
 * Whether the panel may open by itself: once in a run, and only if its place is free or holds an
 * artifact that came by itself as well and has no text that is not saved.
 */
function mayOpenByItself(get: Getter): boolean {
  const run = get(activeRunFamily(0));
  const shown = get(exhibitAtom);
  /** A side chat that is still being fetched has been asked for, so it counts as there. */
  const isTaken =
    (shown && (!shown.quiet || isUnsavedIn(get(draftsAtom), shown.artifactId))) ||
    get(draftAtom) !== null ||
    get(sideChatAtom) ||
    get(sideChatRequestAtom) ||
    get(activeSubagentPanel);
  return run != null && run !== get(openedByRun) && !isTaken;
}

/**
 * Takes in what a call of the reply being written has written so far. The first new artifact that
 * can be previewed opens the panel, under the same rules as one that has been published.
 */
export const followExhibitAtom = atom(
  null,
  (get, set, { callId, args, kind, artifactId }: ArtifactWriting, mayOpen: boolean) => {
    if (artifactId !== undefined) {
      if (get(changesAtom)[callId] !== artifactId) {
        set(changesAtom, (changes) => ({ ...changes, [callId]: artifactId }));
      }
      return;
    }
    if (get(draftAtom) === callId) {
      set(draftArgsAtom, args);
      return;
    }
    if (!mayOpen || kind === undefined || !mayOpenByItself(get)) {
      return;
    }
    set(openedByRun, get(activeRunFamily(0)));
    set(draftArgsAtom, args);
    set(draftAtom, callId);
  },
);

/**
 * Ends the preview of a call that is over. The run may then open the panel again: for what this
 * call has published, or for another try after it was refused.
 */
export const settleExhibitAtom = atom(null, (get, set, callId: string) => {
  if (callId in get(changesAtom)) {
    set(changesAtom, ({ [callId]: _ended, ...changes }) => changes);
  }
  if (get(draftAtom) === callId) {
    set(lastDraftAtom, get(draftArgsAtom));
    set(draftAtom, null);
    set(draftArgsAtom, '');
    set(openedByRun, null);
  }
});

/**
 * Whether the reader wants to stay at the version shown. The number of the next one does not tell:
 * others may have published in between, and the reader of what was the newest is still shown what
 * comes. `newest` is the newest version at the time when the shown one was loaded.
 */
function isHeld({ held, version }: Exhibit, next: number, newest: number | undefined): boolean {
  return held ?? (next !== version + 1 && newest !== version);
}

/**
 * Takes in what the reply being written has published. A panel that shows the artifact moves on to
 * the new version, and an artifact that is new opens if the place is free or holds one that came by
 * itself as well. A reader who has chosen an older version, or has opened something, is left there.
 */
export const offerExhibitAtom = atom(
  null,
  (
    get,
    set,
    artifact: LibraryArtifact,
    mayOpen: boolean,
    newestAt?: (version: number) => number | undefined,
  ) => {
    const shown = get(exhibitAtom);
    if (shown?.artifactId === artifact.artifactId) {
      const isNewer = artifact.version > shown.version;
      if (isNewer && !isHeld(shown, artifact.version, newestAt?.(shown.version))) {
        set(exhibitAtom, { ...artifact, quiet: shown.quiet, held: false });
      }
      return;
    }
    if (!mayOpen || artifact.version !== 1 || !mayOpenByItself(get)) {
      return;
    }
    set(openedByRun, get(activeRunFamily(0)));
    const drawn = get(lastDraftAtom);
    const { title, kind } = parseDraft(drawn);
    const isDrawn = title === artifact.title && kind === artifact.kind;
    set(lastDraftAtom, '');
    set(exhibitAtom, { ...artifact, quiet: true, held: false, ...(isDrawn && { drawn }) });
  },
);
