import { useCallback } from 'react';
import { useSetAtom, useStore } from 'jotai';
import type { ArtifactVersionEvent } from 'librechat-data-provider';
import { draftAtom, exhibitAtom, savedAtom, settleExhibitAtom } from './state';
import { useDeclineArtifactMutation } from '~/data-provider/Exhibits';
import useOffer from './useOffer';

/**
 * Takes in that a run has saved a version and waits to learn how it displays. The panel moves on
 * to it under the same rules as at the end of the call. If it then shows it, its report is the
 * answer. If not, or if nobody can see this tab, the run is told at once, so that it need not wait.
 * A run that only inspects a version changes nothing in the panel.
 */
export default function useDisplayAnswer(): (event: ArtifactVersionEvent) => void {
  const store = useStore();
  const offer = useOffer();
  const settle = useSetAtom(settleExhibitAtom);
  const { mutate: decline } = useDeclineArtifactMutation();
  return useCallback(
    (event) => {
      const { artifactId, version, kind, title, inspect = false } = event;
      const { tool_call_id: callId, message_id: messageId } = event;
      const artifact = { artifactId, version, kind, title };
      if (callId && messageId && !inspect) {
        store.set(savedAtom, (saved) => ({
          ...saved,
          [messageId]: { ...saved[messageId], [callId]: artifact },
        }));
      }
      if (callId && !inspect) {
        /** What was previewed while the call wrote it makes way for what it has saved. */
        settle(callId);
      }
      if (!inspect) {
        offer(artifact);
      }
      const shown = store.get(exhibitAtom);
      const isShown =
        shown?.artifactId === artifactId &&
        shown.version === version &&
        store.get(draftAtom) === null &&
        document.visibilityState === 'visible';
      if (!isShown) {
        decline(event);
      }
    },
    [store, offer, settle, decline],
  );
}
