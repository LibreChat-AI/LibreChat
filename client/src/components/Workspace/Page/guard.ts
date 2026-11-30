import { useEffect } from 'react';
import { atom } from 'jotai';
import type { RefObject } from 'react';

/** Saves the form on Ctrl+S or Cmd+S, the key every editor answers to. */
export function useSaveShortcut(
  form: RefObject<HTMLFormElement | null>,
  enabled: boolean,
  /** A save in flight: the key is still taken from the browser, but submits nothing more,
   *  since `requestSubmit` would bypass the disabled Save button and send it twice. */
  busy = false,
) {
  useEffect(() => {
    if (!enabled) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (!busy) {
          form.current?.requestSubmit();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, enabled, form]);
}

/** Lets the browser ask before a reload or a closed tab would drop unsaved edits. */
export function useUnloadGuard(active: boolean) {
  useEffect(() => {
    if (!active) {
      return;
    }
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [active]);
}

/**
 * Asks before an editor with unsaved edits is left by a route change made outside it, such as
 * the sidebar opening another section. The open editor registers how to ask; the navigation
 * hands it the move to make once the person has chosen. `null` while nothing is unsaved.
 */
export const leaveGuardAtom = atom<((go: () => void) => void) | null>(null);
