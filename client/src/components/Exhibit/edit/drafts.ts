import { useCallback, useContext, useMemo } from 'react';
import { useAtom } from 'jotai';
import type { Draft, DraftFile } from './store';
import { AuthContext } from '~/hooks/AuthContext';
import { draftsAtom } from './store';

/** Paths whose text differs from what was read, in the order they were first changed. */
export const changedOf = (draft: Draft | undefined): string[] =>
  draft
    ? Object.entries(draft.files)
        .filter(([, file]) => file.text !== file.original)
        .map(([path]) => path)
    : [];

/**
 * What is not saved is kept per account, so another account that signs in in this tab cannot read
 * it. A session restored on load names the account `_id` until the account has been asked for.
 */
export function useAccount(): string | undefined {
  const user: { id?: string; _id?: string } | undefined = useContext(AuthContext)?.user;
  return user?.id ?? user?._id;
}

export function useDraft(artifactId: string) {
  const [drafts, setDrafts] = useAtom(draftsAtom);
  const account = useAccount();
  const key = `${account}/${artifactId}`;
  const draft: Draft | undefined = drafts[key];
  const put = useCallback(
    (next: (current: Draft | undefined) => Draft | undefined) =>
      setDrafts((all) => {
        const { [key]: current, ...rest } = all;
        const value = next(current);
        return value ? { ...rest, [key]: value } : rest;
      }),
    [key, setDrafts],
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
