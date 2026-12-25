import { useCallback } from 'react';
import { useDraft } from './drafts';
import { useSave } from './save';

/** The person's edits to one artifact, and saving them. Used once per panel and passed down. */
export default function useEdit(
  artifactId: string,
  limit: number | undefined,
  onSaved: (version: number) => void,
) {
  const draft = useDraft(artifactId);
  const saving = useSave(artifactId, limit, onSaved);
  const { drop: forget } = draft;
  const { clear } = saving;
  /** What went wrong with a save is about the edits that were dropped. */
  const drop = useCallback(() => {
    forget();
    clear();
  }, [clear, forget]);
  return { ...draft, ...saving, drop };
}

export type Edit = ReturnType<typeof useEdit>;

/** `view`: the person may still look. `gone`: the artifact is deleted or not for them any more. */
export type Ended = 'view' | 'gone';

/** What the person is told then. */
export const ENDED = {
  view: 'com_ui_exhibit_editor_view_only',
  gone: 'com_ui_exhibit_editor_gone',
} as const;
