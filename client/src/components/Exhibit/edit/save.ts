import { useCallback, useEffect, useRef, useState } from 'react';
import { useIsMutating } from '@tanstack/react-query';
import { dataService, MutationKeys } from 'librechat-data-provider';
import type {
  TPublishArtifact,
  TArtifactFileInput,
  TArtifactBuildError,
} from 'librechat-data-provider';
import {
  artifactError,
  isArtifactBlocked,
  usePublishArtifactMutation,
} from '~/data-provider/Exhibits';
import { getResponseStatus } from '~/utils/errors';
import { toStored, touchedBy } from './text';
import { useDraft } from './drafts';

/** As on the server. */
export const MAX_NOTE = 100;
/** The server takes no larger request body. */
export const REQUEST_LIMIT = 3 * 1024 * 1024;

export type SaveFailure =
  /**
   * Someone else published first. `touched`: of `paths`, the files that version changed. It holds
   * only while the person's changed files are those `paths`.
   */
  | { kind: 'conflict'; newest: number; touched: string[]; paths: string[] }
  | { kind: 'file_large'; path: string }
  /** More than one request carries: fewer files at a time fit. */
  | { kind: 'request_large' }
  /** The version as a whole would exceed what the deployment keeps. */
  | { kind: 'version_large' }
  | { kind: 'blocked' }
  /** `texts`: the files as they were sent, by path. The lines of the errors are theirs. */
  | { kind: 'build'; errors: TArtifactBuildError[]; texts: Record<string, string> }
  /** Nothing is wrong with the files. They could not be built at this moment. */
  | { kind: 'builder' }
  | { kind: 'failed' };

const size = (text: string): number => new TextEncoder().encode(text).byteLength;

/** Publishes the changed files of the draft as one new version, made by the person. */
export function useSave(
  artifactId: string,
  /** Largest file in bytes. Without it, the server says which file is too large. */
  limit: number | undefined,
  onSaved: (version: number) => void,
) {
  const { draft, changed, settle, rebase } = useDraft(artifactId);
  const publish = usePublishArtifactMutation(artifactId);
  /** Also one started by a panel of this artifact that has been closed since. */
  const isSaving = useIsMutating({ mutationKey: [MutationKeys.publishArtifact, artifactId] }) > 0;
  /** A save can answer after its panel is gone, when what is shown is something else. */
  const isShown = useRef(true);
  useEffect(() => {
    isShown.current = true;
    return () => {
      isShown.current = false;
    };
  }, []);
  /**
   * Set while the person is asked about leaving: showing the saved version changes the address,
   * which would let go of the navigation that waits for their answer.
   */
  const held = useRef<{ version?: number } | null>(null);
  const hold = useCallback(() => {
    held.current ??= {};
  }, []);
  /** `stays`: the person does not leave, so a version saved meanwhile is shown now. */
  const release = useCallback(
    (stays: boolean) => {
      const version = held.current?.version;
      held.current = null;
      if (stays && version !== undefined && isShown.current) {
        onSaved(version);
      }
    },
    [onSaved],
  );
  const [found, setFailure] = useState<SaveFailure | null>(null);
  /** Saving again asks again, and finds out what the newer version changed of the files now changed. */
  const failure =
    found?.kind === 'conflict' && found.paths.join('\n') !== changed.join('\n') ? null : found;

  const failureOf = useCallback(
    async (error: unknown, base: number, texts: Record<string, string>): Promise<SaveFailure> => {
      const paths = Object.keys(texts);
      const found = artifactError(error);
      if (found?.code === 'build_failed') {
        return { kind: 'build', errors: found.errors ?? [], texts };
      }
      if (found?.code === 'build_unavailable') {
        return { kind: 'builder' };
      }
      if (found?.code === 'version_conflict' && found.current) {
        const newest = found.current.artifact.currentVersion;
        const after = found.current.version?.files;
        /** Without both lists every file counts as changed: the question then names them all. */
        const before = await dataService
          .getArtifactVersion(artifactId, base)
          .then(({ version }) => version.files)
          .catch(() => undefined);
        return {
          kind: 'conflict',
          newest,
          paths,
          touched: before && after ? touchedBy(before, after, paths) : paths,
        };
      }
      if (found?.code === 'file_too_large' && found.path) {
        return { kind: 'file_large', path: found.path };
      }
      if (found?.code === 'file_too_large' || found?.code === 'version_too_large') {
        return { kind: 'version_large' };
      }
      if (getResponseStatus(error) === 413) {
        return { kind: 'request_large' };
      }
      if (isArtifactBlocked(error)) {
        return { kind: 'blocked' };
      }
      /** What became of the access says `ended`, from what is known of the artifact. */
      return { kind: 'failed' };
    },
    [artifactId],
  );

  /**
   * `onto`: a version published meanwhile, which the person chose to save on top of. True when
   * nothing is left to save: not so after a failure, or when more was typed while it was saved.
   */
  const save = useCallback(
    async (note: string, onto?: number, onPublished?: () => void): Promise<boolean> => {
      if (!draft || changed.length === 0) {
        return false;
      }
      if (onto !== undefined) {
        rebase(onto);
      }
      const base = onto ?? draft.base;
      /** Editing the newest version keeps the other files of the one published meanwhile. */
      const from = onto !== undefined && draft.from === draft.base ? onto : draft.from;
      const files: TArtifactFileInput[] = changed.map((path) => ({
        path,
        content: toStored(draft.files[path].text, draft.files[path]),
      }));
      const large =
        limit === undefined ? undefined : files.find(({ content }) => size(content) > limit);
      if (large) {
        setFailure({ kind: 'file_large', path: large.path });
        return false;
      }
      const label = note.trim();
      const body: TPublishArtifact = {
        baseVersion: base,
        ...(from !== base && { from }),
        files,
        ...(label && { label }),
      };
      if (size(JSON.stringify(body)) > REQUEST_LIMIT) {
        setFailure({ kind: 'request_large' });
        return false;
      }
      setFailure(null);
      const texts = Object.fromEntries(changed.map((path) => [path, draft.files[path].text]));
      try {
        const { version } = await publish.mutateAsync(body);
        const isLeft = settle(version.number, texts);
        onPublished?.();
        if (held.current) {
          held.current.version = version.number;
        } else if (isShown.current) {
          onSaved(version.number);
        }
        return !isLeft;
      } catch (error) {
        setFailure(await failureOf(error, base, texts));
        return false;
      }
    },
    [changed, draft, failureOf, limit, onSaved, publish, rebase, settle],
  );

  const clear = useCallback(() => setFailure(null), []);
  return { save, failure, clear, limit, isSaving, hold, release };
}
