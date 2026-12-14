import { useMemo } from 'react';
import { atom, getDefaultStore, useAtomValue } from 'jotai';
import type { BrowserSTTBlock } from '~/utils/speech';
import { getBrowserSTTBlock } from '~/utils/speech';

/** Set for the rest of the page's life once the recognizer reports its speech service is out of reach. */
const failedAtom = atom(false);

/** Consecutive `network` errors since the recognizer last produced a result. */
let networkErrors = 0;

/** A take that produced words proves the service is reachable. */
export function noteSpeechHeard(): void {
  networkErrors = 0;
}

/**
 * `service-not-allowed` means the browser refuses the service. `network` while the browser
 * reports being online, twice in a row with no words in between, means the service is
 * unreachable from this build, as in a Chromium fork without Google's speech backend; a single
 * one is as likely a dropped connection. `not-allowed` is a denied microphone, which the user
 * can fix, so it does not count.
 */
export function noteSpeechError(error?: string): void {
  if (error === 'network' && navigator.onLine) {
    networkErrors += 1;
    if (networkErrors < 2) {
      return;
    }
  } else if (error !== 'service-not-allowed') {
    return;
  }
  getDefaultStore().set(failedAtom, true);
}

/** Why browser speech recognition is unusable here, or `null` when it can be tried. */
export default function useBrowserSTTBlock(): BrowserSTTBlock | null {
  const failed = useAtomValue(failedAtom);
  return useMemo(() => getBrowserSTTBlock() ?? (failed ? 'failed' : null), [failed]);
}
