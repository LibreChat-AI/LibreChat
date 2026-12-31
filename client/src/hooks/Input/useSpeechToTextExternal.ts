import { useState, useEffect, useRef, useCallback } from 'react';
import { useAtomValue } from 'jotai';
import { useRecoilState } from 'recoil';
import { useToastContext } from '@librechat/client';
import { STTErrorCode } from 'librechat-data-provider';
import type { TranslationKeys } from '../useLocalize';
import { isSilent, END_SILENCE_MS, START_SILENCE_MS } from './silence';
import { claimMicrophone, releaseMicrophone } from './microphone';
import { useSpeechToTextMutation } from '~/data-provider';
import { decibelValueAtom } from '~/store/speech';
import useLocalize from '../useLocalize';
import { logger } from '~/utils';
import store from '~/store';

export const getBestSupportedMimeType = (
  isTypeSupported: (type: string) => boolean = (type) =>
    typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(type),
  userAgent: string = typeof navigator !== 'undefined' ? navigator.userAgent : '',
) => {
  const types = [
    'audio/ogg;codecs=opus',
    'audio/ogg',
    'audio/wav',
    'audio/webm',
    'audio/webm;codecs=opus',
    'audio/mp4',
  ];

  for (const type of types) {
    if (isTypeSupported(type)) {
      return type;
    }
  }

  const ua = userAgent.toLowerCase();
  if (ua.indexOf('safari') !== -1 && ua.indexOf('chrome') === -1) {
    return 'audio/mp4';
  } else if (ua.indexOf('firefox') !== -1) {
    return 'audio/ogg';
  }

  return 'audio/webm';
};

type Take = { takeId?: number; unattended: boolean };

type SpeechErrorResponse = {
  response?: {
    status?: unknown;
    data?: unknown;
  };
};

const getSpeechErrorToast = (
  error: unknown,
): { key: TranslationKeys; status: 'warning' | 'error' } => {
  const response =
    error != null && typeof error === 'object'
      ? (error as SpeechErrorResponse).response
      : undefined;
  const data =
    response?.data != null && typeof response.data === 'object'
      ? (response.data as { code?: unknown })
      : undefined;
  const code = typeof data?.code === 'string' ? data.code : undefined;
  const status = typeof response?.status === 'number' ? response.status : undefined;

  if (code === STTErrorCode.EMPTY_TRANSCRIPT) {
    return { key: 'com_ui_speech_no_speech', status: 'warning' };
  }
  if (code === STTErrorCode.AUDIO_TOO_LARGE || status === 413) {
    return { key: 'com_ui_speech_audio_too_large', status: 'error' };
  }
  if (code === STTErrorCode.RATE_LIMITED || status === 429) {
    return { key: 'com_ui_speech_busy', status: 'error' };
  }
  if (code === STTErrorCode.UNSUPPORTED_AUDIO || status === 415) {
    return { key: 'com_ui_speech_audio_unsupported', status: 'error' };
  }
  return { key: 'com_ui_speech_transcription_failed', status: 'error' };
};

const useSpeechToTextExternal = (
  setText: (text: string, takeId?: number) => void,
  onTranscriptionComplete: (text: string, takeId?: number) => void,
  onTranscriptionSettled: (takeId?: number) => void,
  autoSendText: number,
) => {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const audioStream = useRef<MediaStream | null>(null);
  const animationFrameIdRef = useRef<number | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);

  /** What the silence monitor heard during the take; `null` until it has looked. */
  const soundRef = useRef<boolean | null>(null);
  /** Cleared on unmount so a queued auto-send cannot fire into a gone composer. */
  const autoSendTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Guards the async permission request: a stream that resolves after unmount
   *  would otherwise hold the microphone open with nothing left to stop it. */
  const isMountedRef = useRef(true);
  /** The latest start owns the permission request until a recorder takes over. */
  const takeRef = useRef<Take | null>(null);
  /** A microphone request is in flight. A start that arrives meanwhile rides on it:
   *  a second request would resolve into a second capture that nothing owns. */
  const startingRef = useRef(false);
  const self = useRef({}).current;
  const [isListening, setIsListening] = useState(false);
  const [isRequestBeingMade, setIsRequestBeingMade] = useState(false);

  const minDecibels = useAtomValue(decibelValueAtom);
  const [languageSTT] = useRecoilState<string>(store.languageSTT);
  const [speechToText] = useRecoilState<boolean>(store.speechToText);
  const [autoTranscribeAudio] = useRecoilState<boolean>(store.autoTranscribeAudio);

  const { mutate: processAudio, isLoading: isProcessing } = useSpeechToTextMutation();

  const getFileExtension = (mimeType: string) => {
    if (mimeType.includes('mp4')) {
      return 'm4a';
    } else if (mimeType.includes('ogg')) {
      return 'ogg';
    } else if (mimeType.includes('wav')) {
      return 'wav';
    } else {
      return 'webm';
    }
  };

  /**
   * Ends everything a take holds open apart from the recorder: the microphone, the
   * silence monitor's frame loop and its audio graph. The one place they are let go,
   * for a stop, an abort, a failed start and an unmount alike, so none of them can
   * leave behind a piece the others remember. Safe to call more than once.
   */
  const releaseCapture = useCallback(() => {
    releaseMicrophone(self);
    audioStream.current?.getTracks().forEach((track) => track.stop());
    audioStream.current = null;

    if (animationFrameIdRef.current !== null) {
      window.cancelAnimationFrame(animationFrameIdRef.current);
      animationFrameIdRef.current = null;
    }

    const context = audioContextRef.current;
    audioContextRef.current = null;
    if (context != null && context.state !== 'closed') {
      void context.close().catch(() => undefined);
    }
  }, [self]);

  const getMicrophonePermission = async () => {
    try {
      const streamData = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: false,
      });
      audioStream.current = streamData ?? null;
    } catch {
      audioStream.current = null;
    }
  };

  const transcribe = (audioBlob: Blob, takeId?: number, autoSend = true) => {
    const formData = new FormData();
    formData.append('audio', audioBlob, `audio.${getFileExtension(audioBlob.type)}`);
    if (languageSTT) {
      formData.append('language', languageSTT);
    }
    processAudio(formData, {
      onSuccess: (data) => {
        if (!isMountedRef.current) {
          return;
        }
        const extractedText = typeof data?.text === 'string' ? data.text : '';
        if (extractedText.trim().length === 0) {
          if (takeRef.current != null && takeRef.current.takeId === takeId) {
            showToast({ message: localize('com_ui_speech_no_speech'), status: 'warning' });
          }
          setIsRequestBeingMade(false);
          onTranscriptionSettled(takeId);
          return;
        }
        setText(extractedText, takeId);
        setIsRequestBeingMade(false);
        onTranscriptionSettled(takeId);
        if (autoSend && autoSendText > -1 && speechToText) {
          if (autoSendTimerRef.current != null) {
            clearTimeout(autoSendTimerRef.current);
            autoSendTimerRef.current = null;
          }
          autoSendTimerRef.current = setTimeout(() => {
            autoSendTimerRef.current = null;
            onTranscriptionComplete(extractedText, takeId);
          }, autoSendText * 1000);
        }
      },
      /* Empty transcripts use the calm no-speech warning; actionable refusals name only the
         safe localized cause, and unexpected failures keep the generic error toast. */
      onError: (error) => {
        if (!isMountedRef.current) {
          return;
        }
        if (takeRef.current != null && takeRef.current.takeId === takeId) {
          const { key, status } = getSpeechErrorToast(error);
          showToast({ message: localize(key), status });
        }
        setIsRequestBeingMade(false);
        onTranscriptionSettled(takeId);
      },
    });
  };

  const handleStop = (recorder: MediaRecorder, chunks: Blob[], take: Take) => {
    if (recorder !== mediaRecorderRef.current) {
      return;
    }
    mediaRecorderRef.current = null;
    /* The browser also fires stop when a headset disconnects or permission is revoked. */
    releaseCapture();
    setIsListening(false);

    const { takeId, unattended } = take;
    if (chunks.length > 0) {
      const audioBlob = new Blob(chunks, { type: recorder.mimeType });
      setIsRequestBeingMade(true);
      if (soundRef.current !== false) {
        transcribe(audioBlob, takeId);
        return;
      }

      /* The monitor's threshold sits above soft speech, so hearing nothing is only grounds
         to look: the recording itself decides whether there is anything to transcribe. */
      void isSilent(audioBlob).then((silent) => {
        /* Dropped, or the composer left, while the recording was being read. */
        if (takeRef.current !== take) {
          setIsRequestBeingMade(false);
          return;
        }
        if (!silent) {
          /* Soft speech or a noisy room. With nobody known to be there, the words wait in the
             composer: sent by themselves, a room's noise could keep a conversation going. */
          transcribe(audioBlob, takeId, !unattended);
          return;
        }
        showToast({ message: localize('com_ui_speech_no_speech'), status: 'warning' });
        setIsRequestBeingMade(false);
        onTranscriptionSettled(takeId);
      });
    } else {
      showToast({ message: localize('com_ui_speech_too_short'), status: 'warning' });
      onTranscriptionSettled(takeId);
    }
  };

  const monitorSilence = (stream: MediaStream, stopRecording: () => void) => {
    /* Held so it can be closed again: without this the ref below is never
       assigned, its guard is always true, and every take leaves another audio
       context open until the browser refuses to grant one. */
    const audioContext = new AudioContext();
    audioContextRef.current = audioContext;
    const audioStreamSource = audioContext.createMediaStreamSource(stream);
    const analyser = audioContext.createAnalyser();
    /* A floor at or above the ceiling (-30 dB unless moved) throws, ending the take. */
    if (minDecibels >= analyser.maxDecibels) {
      analyser.maxDecibels = minDecibels + 1;
    }
    analyser.minDecibels = minDecibels;
    audioStreamSource.connect(analyser);

    const bufferLength = analyser.frequencyBinCount;
    const domainData = new Uint8Array(bufferLength);
    let lastSoundTime = Date.now();

    const detectSound = () => {
      analyser.getByteFrequencyData(domainData);
      const isSoundDetected = domainData.some((value) => value > 0);
      soundRef.current = soundRef.current === true || isSoundDetected;

      if (isSoundDetected) {
        lastSoundTime = Date.now();
      }

      const timeSinceLastSound = Date.now() - lastSoundTime;
      const patience = soundRef.current ? END_SILENCE_MS : START_SILENCE_MS;
      const isOverSilenceThreshold = timeSinceLastSound > patience;

      if (isOverSilenceThreshold) {
        stopRecording();
        return;
      }

      animationFrameIdRef.current = window.requestAnimationFrame(detectSound);
    };

    animationFrameIdRef.current = window.requestAnimationFrame(detectSound);
  };

  const startRecording = async (takeId?: number, unattended = false) => {
    if (isRequestBeingMade) {
      showToast({ message: localize('com_ui_speech_transcription_pending'), status: 'warning' });
      return;
    }

    /* Checked before the microphone is requested, and here rather than in
       `externalStartRecording`, so every caller — the mic button, the dictation
       shortcut, an auto-start — is covered. A webview that exposes
       `getUserMedia` without `MediaRecorder` would otherwise hold a live
       capture that no Stop control can reach: construction throws after
       permission is granted, `isListening` stays false, and the tracks run
       until the composer unmounts. */
    if (typeof MediaRecorder === 'undefined') {
      showToast({
        message: localize('com_ui_speech_recording_not_supported'),
        status: 'error',
      });
      return;
    }

    /** Another field is recording. Its take is not this one's to share or to end. */
    if (!claimMicrophone(self)) {
      showToast({ message: localize('com_ui_speech_in_use'), status: 'warning' });
      return;
    }

    /* The browser can take seconds to answer (a permission prompt, a headset
       switching profile) and nothing is listening yet for a Stop to reach, so a
       second start would open a second capture whose recorder overwrote the
       first and left it running with no way to stop it. Keep the take id the
       caller just moved to, and let the request already open serve it. */
    if (takeRef.current && mediaRecorderRef.current?.state === 'recording') {
      takeRef.current.takeId = takeId;
      takeRef.current.unattended = unattended;
      return;
    }
    takeRef.current = { takeId, unattended };
    if (startingRef.current) {
      return;
    }

    if (!audioStream.current) {
      startingRef.current = true;
      await getMicrophonePermission();
      startingRef.current = false;
      /* Abandoned while the browser was asking: the composer left, or the take
         was dropped. The capture it granted has no owner to release it. */
      if (!isMountedRef.current || takeRef.current == null) {
        releaseCapture();
        return;
      }
    }

    if (audioStream.current) {
      try {
        const chunks: Blob[] = [];
        const take = takeRef.current;
        soundRef.current = null;
        const bestMimeType = getBestSupportedMimeType();

        const recorder = new MediaRecorder(audioStream.current, { mimeType: bestMimeType });
        mediaRecorderRef.current = recorder;
        recorder.addEventListener('dataavailable', (event: BlobEvent) => {
          if (recorder === mediaRecorderRef.current) {
            chunks.push(event.data);
          }
        });
        recorder.addEventListener('stop', () => handleStop(recorder, chunks, take));
        recorder.start(100);
        if (!audioContextRef.current && autoTranscribeAudio && speechToText) {
          monitorSilence(audioStream.current, stopRecording);
        }
        setIsListening(true);
      } catch (error) {
        /* Nothing is listening for a Stop to reach, so nothing else will end the
           take: `stopRecording` returns early without a recorder and unmount
           cleanup is the only other path. Leaving the microphone open keeps its
           light on behind a UI that offers no way to stop it, and a recorder that
           did start would upload what it heard after the failure toast. */
        externalAbortRecording();
        logger.error('Failed to start recording:', error);
        showToast({ message: localize('com_ui_speech_recording_start_error'), status: 'error' });
      }
    } else {
      releaseMicrophone(self);
      showToast({ message: localize('com_ui_microphone_unavailable'), status: 'error' });
    }
  };

  const stopRecording = () => {
    if (!mediaRecorderRef.current) {
      return;
    }

    if (mediaRecorderRef.current.state === 'recording') {
      mediaRecorderRef.current.stop();
      releaseCapture();
      setIsListening(false);
    } else {
      showToast({ message: localize('com_ui_speech_not_recording'), status: 'error' });
    }
  };
  const externalStartRecording = (takeId?: number, unattended?: boolean) => {
    if (isListening) {
      showToast({ message: localize('com_ui_speech_already_recording'), status: 'warning' });
      return;
    }

    void startRecording(takeId, unattended);
  };

  const externalStopRecording = () => {
    if (!isListening) {
      showToast({ message: localize('com_ui_speech_not_recording'), status: 'warning' });
      return;
    }

    stopRecording();
  };

  /** Detach before stop so even synchronous recorder events belong to a discarded take. */
  const externalAbortRecording = () => {
    takeRef.current = null;

    const recorder = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    if (recorder && recorder.state !== 'inactive') {
      recorder.stop();
    }

    releaseCapture();
    setIsListening(false);
  };

  /* Navigating away mid-take ends neither path above: the recorder keeps
     running, the microphone tracks stay live, the silence monitor keeps
     scheduling frames, and the audio graph outlives the page that opened it.
     The release is a stable callback over refs, so this runs once. */
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      takeRef.current = null;

      if (autoSendTimerRef.current) {
        clearTimeout(autoSendTimerRef.current);
        autoSendTimerRef.current = null;
      }

      const recorder = mediaRecorderRef.current;
      mediaRecorderRef.current = null;
      if (recorder && recorder.state !== 'inactive') {
        recorder.stop();
      }

      releaseCapture();
    };
  }, [releaseCapture]);

  return {
    isListening,
    externalStopRecording,
    externalAbortRecording,
    externalStartRecording,
    /* Also covers the read of a recording before it is uploaded. */
    isLoading: isProcessing || isRequestBeingMade,
  };
};

export default useSpeechToTextExternal;
