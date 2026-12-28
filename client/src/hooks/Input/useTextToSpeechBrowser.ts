import { useMemo, useCallback, useSyncExternalStore } from 'react';
import { useRecoilValue } from 'recoil';
import type { VoiceOption } from '~/common';
import { subscribeSpeechVoices, getSpeechVoicesSnapshot } from '~/utils';
import store from '~/store';

/**
 * The utterance the page is speaking. Firefox ends a cancelled utterance with the same `end` event
 * as a finished one, and any message's button cancels what another hook started, so whether it was
 * heard to its end is decided by it still being this one.
 */
let current: SpeechSynthesisUtterance | null = null;

const cancelSynthesis = () => {
  current = null;
  window.speechSynthesis.cancel();
};

function useTextToSpeechBrowser({
  setIsSpeaking,
}: {
  setIsSpeaking: React.Dispatch<React.SetStateAction<boolean>>;
}) {
  const voiceName = useRecoilValue(store.voice);
  const cloudBrowserVoices = useRecoilValue(store.cloudBrowserVoices);
  const { voices: availableVoices, supported: isSpeechSynthesisSupported } = useSyncExternalStore(
    subscribeSpeechVoices,
    getSpeechVoicesSnapshot,
    getSpeechVoicesSnapshot,
  );

  const voices = useMemo(() => {
    const filteredVoices = availableVoices.filter(
      (v) => cloudBrowserVoices || v.localService === true,
    );
    return filteredVoices.map((v): VoiceOption => ({ value: v.name, label: v.name }));
  }, [availableVoices, cloudBrowserVoices]);

  /** Reports whether an utterance was actually queued: autoplay must not mark a run as
   *  played when the voice list has not loaded yet, or the message is never spoken.
   *  `onFinished` runs only if it was spoken to its end. */
  const generateSpeechLocal = useCallback(
    (text: string, onFinished?: () => void): boolean => {
      if (!isSpeechSynthesisSupported) {
        console.warn('Speech synthesis is not supported');
        return false;
      }

      const synth = window.speechSynthesis;
      const voice = voices.find((v) => v.value === voiceName);

      if (!voice) {
        console.warn('Selected voice not found');
        return false;
      }

      try {
        cancelSynthesis();
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.voice = synth.getVoices().find((v) => v.name === voice.value) || null;
        utterance.onend = () => {
          setIsSpeaking(false);
          if (current === utterance) {
            current = null;
            onFinished?.();
          }
        };
        utterance.onerror = (event) => {
          if (event.error === 'interrupted' || event.error === 'canceled') {
            setIsSpeaking(false);
            return;
          }

          console.error('Speech synthesis error:', event);
          setIsSpeaking(false);
        };
        setIsSpeaking(true);
        current = utterance;
        synth.speak(utterance);
        return true;
      } catch (error) {
        console.error('Error generating speech:', error);
        setIsSpeaking(false);
        return false;
      }
    },
    [isSpeechSynthesisSupported, voices, voiceName, setIsSpeaking],
  );

  const cancelSpeechLocal = useCallback(() => {
    if (!isSpeechSynthesisSupported) {
      return;
    }

    try {
      cancelSynthesis();
    } catch (error) {
      console.error('Error cancelling speech:', error);
    } finally {
      setIsSpeaking(false);
    }
  }, [isSpeechSynthesisSupported, setIsSpeaking]);

  return { generateSpeechLocal, cancelSpeechLocal, voices, isSpeechSynthesisSupported };
}

export default useTextToSpeechBrowser;
