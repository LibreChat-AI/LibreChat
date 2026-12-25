import { useRef, useCallback } from 'react';
import { useSetRecoilState } from 'recoil';
import { useParams } from 'react-router-dom';
import { Constants } from 'librechat-data-provider';
import { BrowserAudio as BrowserAudioDriver } from '@librechat/chat/components';
import type { AutoPlayProps } from './AutoPlayAudio';
import useTextToSpeechBrowser from '~/hooks/Input/useTextToSpeechBrowser';
import useAutoplayTrigger from '~/hooks/Audio/useAutoplayTrigger';
import { logger } from '~/utils';
import store from '~/store';

/**
 * Autoplay driver for the Browser TTS engine. `StreamAudio` covers the external engine by
 * streaming server audio into the global `<audio>` element; the Web Speech API has no such
 * element, so the utterance is spoken directly off the shared autoplay gate.
 */
export default function BrowserAudio({ index = 0, onFinished }: AutoPlayProps) {
  const { conversationId: paramId } = useParams();
  const setIsSpeaking = useSetRecoilState(store.globalAudioPlayingFamily(index));
  const setAudioRunId = useSetRecoilState(store.audioRunFamily(index));

  const { shouldPlay, activeRunId, latestMessage } = useAutoplayTrigger(index);
  const { generateSpeechLocal, cancelSpeechLocal } = useTextToSpeechBrowser({ setIsSpeaking });

  const messageId = latestMessage?.messageId;
  /* Read when speech starts and when it ends, neither of which may give `speak` a new identity:
     that would have the driver speak again. */
  const messageRef = useRef(latestMessage);
  messageRef.current = latestMessage;
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;
  // The primary route must adopt a persisted reply before its cleanup can cancel playback.
  const awaitingRoute =
    index === 0 &&
    paramId === Constants.NEW_CONVO &&
    !!latestMessage?.conversationId &&
    latestMessage.conversationId !== paramId;
  const speak = useCallback(
    (text: string) => {
      logger.log('BrowserAudio.tsx - speaking message:', messageId);
      const message = messageRef.current;
      return generateSpeechLocal(text, () => {
        if (message != null) {
          onFinishedRef.current?.(message);
        }
      });
    },
    [generateSpeechLocal, messageId],
  );

  return (
    <BrowserAudioDriver
      routeKey={paramId}
      shouldPlay={shouldPlay && !awaitingRoute}
      activeRunId={activeRunId}
      latestMessage={latestMessage}
      speak={speak}
      cancel={cancelSpeechLocal}
      onStarted={setAudioRunId}
    />
  );
}
