import { memo } from 'react';
import { useRecoilValue } from 'recoil';
import type { TMessage } from 'librechat-data-provider';
import BrowserAudio from './BrowserAudio';
import StreamAudio from './StreamAudio';
import { TTSEndpoints } from '~/common';
import store from '~/store';

export type AutoPlayProps = {
  index?: number;
  /** The reply was read aloud to its end: not stopped, cut short, or failed on the way. */
  onFinished?: (message: TMessage) => void;
};

/**
 * Mount point for "Autoplay Latest Message". Playback has to honor the selected TTS engine
 * the same way the message speaker button does, otherwise the Browser engine silently falls
 * through to the external endpoint and never reaches the Web Speech API.
 */
function AutoPlayAudio({ index = 0, onFinished }: AutoPlayProps) {
  const engineTTS = useRecoilValue<string>(store.engineTTS);
  const speechSettingsInitialized = useRecoilValue(store.speechSettingsInitialized);

  if (!speechSettingsInitialized) {
    return null;
  }

  const AutoPlayComponents = {
    [TTSEndpoints.browser]: BrowserAudio,
    [TTSEndpoints.external]: StreamAudio,
  };

  const SelectedAutoPlay = AutoPlayComponents[engineTTS];
  if (!SelectedAutoPlay) {
    return null;
  }

  return <SelectedAutoPlay index={index} onFinished={onFinished} />;
}

export default memo(AutoPlayAudio);
