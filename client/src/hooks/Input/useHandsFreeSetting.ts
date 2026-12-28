import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { useRecoilValue } from 'recoil';
import type { TranslationKeys } from '~/hooks/useLocalize';
import { handsFreeAtom } from '~/store/speech';
import store from '~/store';

/**
 * The hands-free switch with the settings it needs and does not have. A take has to end and be sent
 * by itself, and its reply has to be read aloud, or there is no end of a reply to listen after.
 */
export default function useHandsFreeSetting(): { enabled: boolean; missing: TranslationKeys[] } {
  const enabled = useAtomValue(handsFreeAtom);
  const speechToText = useRecoilValue(store.speechToText);
  const autoTranscribeAudio = useRecoilValue(store.autoTranscribeAudio);
  const autoSendText = useRecoilValue(store.autoSendText);
  const textToSpeech = useRecoilValue(store.textToSpeech);
  const automaticPlayback = useRecoilValue(store.automaticPlayback);

  return useMemo(() => {
    const needs: [boolean, TranslationKeys][] = [
      [speechToText, 'com_nav_speech_to_text'],
      [autoTranscribeAudio, 'com_nav_auto_transcribe_audio'],
      [autoSendText > -1, 'com_nav_auto_send_text'],
      [textToSpeech, 'com_nav_text_to_speech'],
      [automaticPlayback, 'com_nav_automatic_playback'],
    ];
    return { enabled, missing: needs.filter(([met]) => !met).map(([, key]) => key) };
  }, [enabled, speechToText, autoTranscribeAudio, autoSendText, textToSpeech, automaticPlayback]);
}
