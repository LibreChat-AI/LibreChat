import { useCallback, useRef } from 'react';
import { hasLostFocus } from '../focus';
import { useDraft } from './drafts';
import { useSave } from './save';

/** The text that is edited, and the button that starts it. */
type Place = 'text' | 'start';

/** The person's edits to one artifact, and saving them. Used once per panel and passed down. */
export default function useEdit(
  artifactId: string,
  limit: number | undefined,
  onSaved: (version: number) => void,
) {
  const draft = useDraft(artifactId);
  /**
   * Edit, Stop, Discard and Save go away once used, and the focus with them. This is where it goes
   * on. Kept here, because the files may leave the screen in between to be loaded again.
   */
  const next = useRef<Place | null>(null);
  const saving = useSave(artifactId, limit, (version) => {
    next.current = 'start';
    onSaved(version);
  });
  const { drop: forget, start: begin } = draft;
  const { clear } = saving;
  /** What went wrong with a save is about the edits that were dropped. */
  const drop = useCallback(() => {
    forget();
    clear();
  }, [clear, forget]);
  const start = useCallback(
    (from: number, base: number) => {
      next.current = 'text';
      begin(from, base);
    },
    [begin],
  );
  /** Drops the edits as the person's own step in the editor, which goes on from there. */
  const stop = useCallback(() => {
    next.current = 'start';
    drop();
  }, [drop]);
  /** Takes the focus when it is meant for this place and is still nowhere. Says whether it did. */
  const land = useCallback((place: Place, element: HTMLElement): boolean => {
    if (next.current !== place) {
      return false;
    }
    next.current = null;
    if (!hasLostFocus()) {
      return false;
    }
    element.focus({ preventScroll: true });
    return true;
  }, []);
  return { ...draft, ...saving, start, drop, stop, land };
}

export type Edit = ReturnType<typeof useEdit>;

/** `view`: the person may still look. `gone`: the artifact is deleted or not for them any more. */
export type Ended = 'view' | 'gone';

/** What the person is told then. */
export const ENDED = {
  view: 'com_ui_exhibit_editor_view_only',
  gone: 'com_ui_exhibit_editor_gone',
} as const;
