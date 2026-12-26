import { atom } from 'jotai';
import { Time, APP_REVISION_META } from 'librechat-data-provider';
import { createStorageAtom } from '~/store/jotai-utils';

const LEFT_KEY = 'updateNoticeLeft';

/** The app files this page was built from. Absent where no server wrote it, as in development. */
export const pageRevision = (): string | null =>
  document.querySelector<HTMLMetaElement>(`meta[name="${APP_REVISION_META}"]`)?.content || null;

/** The server has newer app files, or settings that differ for this person. */
export const filesChangedAtom = atom(false);
export const settingsChangedAtom = atom(false);
export const changedAtom = atom((get) => get(filesChangedAtom) || get(settingsChangedAtom));

/** What a reload would take from somebody who has not sent it yet. */
export interface Losses {
  text?: boolean;
  files?: boolean;
  quotes?: boolean;
}

/** By the editor that reports it; an editor with nothing to lose has no entry. */
export const reportedLossesAtom = atom<ReadonlyMap<string, Losses>>(new Map());

export const lossesAtom = atom((get): Losses => {
  const reported = [...get(reportedLossesAtom).values()];
  return {
    text: reported.some(({ text }) => text),
    files: reported.some(({ files }) => files),
    quotes: reported.some(({ quotes }) => quotes),
  };
});

/** Until when "Later" hides the notice, in this browser and all its tabs. */
export const laterAtom = createStorageAtom<number>('updateNoticeLater', 0);

/** Remembers which page an update left, so a reload that brings the same page again is quiet. */
export function rememberUpdate(): void {
  try {
    sessionStorage.setItem(LEFT_KEY, JSON.stringify([pageRevision(), Date.now()]));
  } catch {
    // Without session storage the notice can only come back sooner.
  }
}

/** Until when this page load stays quiet, because an update has just landed on the page it left. */
function readQuiet(): number {
  try {
    const [left, at]: [string | null, number] = JSON.parse(
      sessionStorage.getItem(LEFT_KEY) ?? '[null,0]',
    );
    return left != null && left === pageRevision() ? at + Time.TEN_MINUTES : 0;
  } catch {
    return 0;
  }
}

/** Read once: pressing Update quiets the page it brings, not this one. */
export const quietAtom = atom(readQuiet());

export function applyUpdate(): void {
  rememberUpdate();
  window.location.reload();
}
