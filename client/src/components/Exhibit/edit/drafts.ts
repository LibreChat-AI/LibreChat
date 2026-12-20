import { useCallback, useMemo } from 'react';
import { atom, useAtom } from 'jotai';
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

/** Keyed by artifact. Above the frame, so switching between the page and the code loses nothing. */
export const draftsAtom = atom<Record<string, Draft>>({});

/** Paths whose text differs from what was read, in the order they were first changed. */
export const changedOf = (draft: Draft | undefined): string[] =>
  draft
    ? Object.entries(draft.files)
        .filter(([, file]) => file.text !== file.original)
        .map(([path]) => path)
    : [];

export function useDraft(artifactId: string) {
  const [drafts, setDrafts] = useAtom(draftsAtom);
  const draft: Draft | undefined = drafts[artifactId];
  const put = useCallback(
    (next: (current: Draft | undefined) => Draft | undefined) =>
      setDrafts((all) => {
        const { [artifactId]: current, ...rest } = all;
        const value = next(current);
        return value ? { ...rest, [artifactId]: value } : rest;
      }),
    [artifactId, setDrafts],
  );
  const changed = useMemo(() => changedOf(draft), [draft]);
  return {
    draft,
    changed,
    start: useCallback(
      (from: number, base: number) => put((current) => current ?? { from, base, files: {} }),
      [put],
    ),
    write: useCallback(
      (path: string, text: string, read: Omit<DraftFile, 'text'>) =>
        put((current) =>
          current
            ? {
                ...current,
                files: { ...current.files, [path]: { ...read, ...current.files[path], text } },
              }
            : current,
        ),
      [put],
    ),
    /** After another version was published: save on top of it. */
    rebase: useCallback(
      (newest: number) =>
        put((current) =>
          current
            ? {
                ...current,
                base: newest,
                /** Editing the newest version keeps the newest one's other files. */
                from: current.from === current.base ? newest : current.from,
              }
            : current,
        ),
      [put],
    ),
    drop: useCallback(() => put(() => undefined), [put]),
  };
}
