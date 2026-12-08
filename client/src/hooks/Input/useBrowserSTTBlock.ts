import { useMemo } from 'react';
import { atom, getDefaultStore, useAtomValue } from 'jotai';
import type { BrowserSTTBlock } from '~/utils/speech';
import { getBrowserSTTBlock } from '~/utils/speech';

/** Set for the rest of the page's life once the recognizer reports its speech service is out of reach. */
const failedAtom = atom(false);

/**
 * `service-not-allowed` means the browser refuses the service. `network` while the browser
 * reports being online means the service is unreachable from this build, as in a Chromium
 * fork without Google's speech backend. `not-allowed` is a denied microphone, which the user can
 * fix, so it does not count.
 */
export function noteSpeechError(error?: string): void {
  if (error === 'service-not-allowed' || (error === 'network' && navigator.onLine)) {
    getDefaultStore().set(failedAtom, true);
  }
}

/** Why browser speech recognition is unusable here, or `null` when it can be tried. */
export default function useBrowserSTTBlock(): BrowserSTTBlock | null {
  const failed = useAtomValue(failedAtom);
  return useMemo(() => getBrowserSTTBlock() ?? (failed ? 'failed' : null), [failed]);
}
