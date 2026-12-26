import { useCallback, useContext, useMemo } from 'react';
import { useAtom } from 'jotai';
import type { Draft, DraftFile } from './store';
import { AuthContext } from '~/hooks/AuthContext';
import { changedOf, draftsAtom } from './store';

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
                /** A file that was not changed is read anew, so that it shows that version's text. */
                files: Object.fromEntries(
                  changedOf(current).map((path) => [path, current.files[path]]),
                ),
              }
            : current,
        ),
      [put],
    ),
    drop: useCallback(() => put(() => undefined), [put]),
    /**
     * Version `saved` was published with the texts `sent`. What was typed since stays, on top of
     * that version. Says whether there is any.
     */
    settle: useCallback(
      (saved: number, sent: Record<string, string>): boolean => {
        let isLeft = false;
        put((current) => {
          if (!current) {
            return current;
          }
          /** A file without a change stays too, so that the one on screen is not read again. */
          const files = Object.entries(current.files).map(
            ([path, file]) => [path, { ...file, original: sent[path] ?? file.original }] as const,
          );
          const next = { from: saved, base: saved, files: Object.fromEntries(files) };
          isLeft = changedOf(next).length > 0;
          return isLeft ? next : undefined;
        });
        return isLeft;
      },
      [put],
    ),
  };
}
